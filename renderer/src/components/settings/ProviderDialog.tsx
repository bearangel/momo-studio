// renderer/src/components/settings/ProviderDialog.tsx
//
// 添加供应商对话框（仅用于创建；编辑在 ProviderSettings 右列配置卡）。
// v31 两段式（spec §7.1）：第一步预设卡片选择（预填 + 种子模型 + 已添加徽标），
// 第二步表单（预填可改，补 API Key）；底部「自定义供应商」保留旧手填路径。
import { useEffect, useState, type FormEvent } from 'react';
import { Link2 } from 'lucide-react';
import { ipc } from '../../ipc/client';
import { useProviderStore } from '../../stores/provider.store';
import { MAX_CONCURRENCY_ERROR_TEXT, MAX_CONCURRENCY_PLACEHOLDER, isMaxConcurrencyError, toMaxConcurrencyInput } from '../../lib/provider-concurrency';
import { STREAM_IDLE_TIMEOUT_ERROR_TEXT, STREAM_IDLE_TIMEOUT_PLACEHOLDER, isStreamIdleTimeoutError, toStreamIdleTimeoutInput } from '../../lib/provider-timeout';
import type { ModelProvider, ProviderPreset, ProviderPlatform } from '../../ipc/types';
import { Dialog } from '../ui/Dialog';
import { Button } from '../ui/Button';
import { Input } from '../ui/Input';
import { Select } from '../ui/Select';
import { Checkbox } from '../ui/Checkbox';

interface Props {
  open: boolean;
  onClose: () => void;
  onSaved: (created: ModelProvider) => void;
}

export function ProviderDialog({ open, onClose, onSaved }: Props) {
  // view：select=预设选择；form=预设表单（预填）；custom=手填（旧路径）
  const [view, setView] = useState<'select' | 'form' | 'custom'>('select');
  const [preset, setPreset] = useState<ProviderPreset | null>(null);
  const [presets, setPresets] = useState<ProviderPreset[]>([]);
  const [name, setName] = useState('');
  const [platform, setPlatform] = useState<ProviderPlatform>('openai');
  const [baseUrl, setBaseUrl] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [isDefault, setIsDefault] = useState(false);
  const [maxConcurrencyRaw, setMaxConcurrencyRaw] = useState('');
  const [maxConcurrencyError, setMaxConcurrencyError] = useState<string | null>(null);
  const [streamIdleTimeoutRaw, setStreamIdleTimeoutRaw] = useState('');
  const [streamIdleTimeoutError, setStreamIdleTimeoutError] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string; warning?: string } | null>(null);
  const [saving, setSaving] = useState(false);

  const providers = useProviderStore((s) => s.providers);
  const loadProviders = useProviderStore((s) => s.loadProviders);

  useEffect(() => {
    if (!open) return;
    setView('select');
    setPreset(null);
    setName(''); setBaseUrl(''); setApiKey(''); setIsDefault(false);
    setMaxConcurrencyRaw(''); setMaxConcurrencyError(null);
    setStreamIdleTimeoutRaw(''); setStreamIdleTimeoutError(null);
    setTestResult(null);
    void loadProviders();
    ipc.provider.listPresets().then(setPresets).catch(() => setPresets([]));
  }, [open, loadProviders]);

  const choosePreset = (p: ProviderPreset): void => {
    setPreset(p);
    setName(p.name);
    setBaseUrl(p.baseUrl);
    setPlatform(p.platform);
    setView('form');
  };

  const handleTest = async (): Promise<void> => {
    setTesting(true);
    setTestResult(null);
    try {
      // 测试连接打的是 chat completions 端点，必须带真实模型名——对话框没有模型
      // 输入框，按路径自动选（2026-12-01 修复：此前传空 model，主进程空 model 守卫
      // 直接返回「请先填写模型名」，导致添加供应商时的测试连接必然失败）。
      let model = '';
      if (view === 'form' && preset) {
        // 预设路径：预设表首个非向量/非重排模型（chat）。聚合商预设 models 为空 → 落到提示。
        model = preset.models.find((m) => m.kind !== 'embedding' && m.kind !== 'rerank')?.id ?? '';
      }
      if (!model && view === 'custom') {
        // 自定义路径：零副作用拉取模型列表（probeModels）取首个非向量/非重排模型；
        // 端点无 /models 等拉取失败 → 落到提示，不向远端发空 model 请求。
        try {
          const probed = await ipc.provider.probeModels({ baseUrl, apiKey, platform });
          model = probed.models.find((m) => m.kind !== 'embedding' && m.kind !== 'rerank')?.id ?? '';
        } catch {
          // 统一由下方提示兜底
        }
      }
      if (!model) {
        setTestResult({
          ok: false,
          message: '无法自动确定用于测试的模型：该供应商未返回可用的对话模型列表，请先保存后在「模型服务」页发起检查连接',
        });
        return;
      }
      const r = await ipc.provider.testConnection({ baseUrl, apiKey, model });
      setTestResult(r.ok ? { ok: true, message: '连接成功', warning: r.warning } : { ok: false, message: r.error ?? '连接失败', warning: r.warning });
    } catch (e) {
      setTestResult({ ok: false, message: e instanceof Error ? e.message : String(e) });
    } finally {
      setTesting(false);
    }
  };

  const handleSubmit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    setMaxConcurrencyError(null);
    setStreamIdleTimeoutError(null);
    setSaving(true);
    try {
      const created = await ipc.provider.create({
        name, baseUrl, apiKey, platform, isDefault,
        // 键始终带：留空时值是 null（按默认值 3 生效），非法值由主进程校验拒绝
        maxConcurrency: toMaxConcurrencyInput(maxConcurrencyRaw),
        // 键始终带：留空时值是 null（按默认值 600s 生效），非法值由主进程校验拒绝
        streamIdleTimeoutSec: toStreamIdleTimeoutInput(streamIdleTimeoutRaw),
        ...(view === 'form' && preset ? { presetKey: preset.key } : {}),
      });
      onSaved(created);
      onClose();
    } catch (err) {
      if (isMaxConcurrencyError(err)) {
        // 该字段的校验错误内联显示在字段下方，对话框不关闭；其他保存错误仍走 alert
        setMaxConcurrencyError(MAX_CONCURRENCY_ERROR_TEXT);
        return;
      }
      if (isStreamIdleTimeoutError(err)) {
        setStreamIdleTimeoutError(STREAM_IDLE_TIMEOUT_ERROR_TEXT);
        return;
      }
      alert(`保存失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSaving(false);
    }
  };

  if (!open) return null;

  // ── 第一步：预设选择 ──────────────────────────────────────────────────────
  if (view === 'select') {
    return (
      <Dialog open onClose={onClose} title="添加供应商" width={520}>
        <div className="flex flex-col gap-3">
          <div className="grid grid-cols-2 gap-2" data-testid="preset-grid">
            {presets.map((p) => {
              const added = providers.some((x) => x.presetKey === p.key);
              return (
                <button key={p.key} type="button" onClick={() => choosePreset(p)}
                  className="flex flex-col items-start gap-1 rounded border border-subtle bg-surface-2 px-3 py-2 text-left hover:bg-surface-3">
                  <span className="flex w-full items-center justify-between gap-1">
                    <span className="text-sm text-primary">{p.name}</span>
                    {added && (
                      <span className="rounded bg-surface-3 px-1.5 py-0.5 text-[10px] text-secondary">已添加</span>
                    )}
                  </span>
                  <span className="text-xs text-tertiary">
                    {p.fetchListHint ? '创建后可拉取模型列表' : `预置 ${p.models.length} 个常用模型`}
                  </span>
                </button>
              );
            })}
          </div>
          <Button type="button" variant="ghost" onClick={() => { setPreset(null); setView('custom'); }}>
            自定义供应商
          </Button>
        </div>
      </Dialog>
    );
  }

  // ── 第二步：表单（预设预填可改 / 自定义手填） ──────────────────────────────
  return (
    <Dialog open onClose={() => setView('select')} title={view === 'form' ? `添加 ${preset?.name ?? ''}` : '添加供应商'} width={420}>
      <form onSubmit={handleSubmit} className="flex flex-col gap-3">
        {view === 'form' && preset?.docsUrl && (
          <a href={preset.docsUrl} target="_blank" rel="noreferrer"
            className="inline-flex items-center gap-1 text-xs text-accent-600 dark:text-accent-300">
            <Link2 size={12} strokeWidth={1.75} aria-hidden /> 获取 API Key（{preset.name} 控制台）
          </a>
        )}
        <Input label="名称" value={name} onChange={(e) => setName(e.target.value)} required />
        <Select label="平台" value={platform} onChange={(e) => setPlatform(e.target.value as ProviderPlatform)}>
          <option value="openai">OpenAI 兼容</option>
          <option value="anthropic">Anthropic</option>
        </Select>
        <Input label="Base URL" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} required
          placeholder="https://open.bigmodel.cn/api/paas/v4" />
        <Input label="API Key" type="password" value={apiKey} onChange={(e) => setApiKey(e.target.value)} required />
        <Checkbox label="设为默认供应商" checked={isDefault} onChange={(e) => setIsDefault(e.target.checked)} />
        <div className="flex flex-col gap-1">
          <Input label="并发上限" type="text" inputMode="numeric" placeholder={MAX_CONCURRENCY_PLACEHOLDER}
            className="w-24" value={maxConcurrencyRaw}
            onChange={(e) => { setMaxConcurrencyRaw(e.target.value); setMaxConcurrencyError(null); }} />
          <p className="text-xs text-tertiary">同时执行的派发子任务数上限，超出时自动排队。0 = 不限制，留空 = 3</p>
          {maxConcurrencyError !== null && (
            <p className="text-xs text-status-error" role="alert">{maxConcurrencyError}</p>
          )}
        </div>
        <div className="flex flex-col gap-1">
          <Input label="流空闲超时（秒）" type="text" inputMode="numeric" placeholder={STREAM_IDLE_TIMEOUT_PLACEHOLDER}
            className="w-28" value={streamIdleTimeoutRaw}
            onChange={(e) => { setStreamIdleTimeoutRaw(e.target.value); setStreamIdleTimeoutError(null); }} />
          <p className="text-xs text-tertiary">模型响应允许的最长静默等待时长（含响应头与流中断）。0 = 对话回合不限制，留空 = 600</p>
          {streamIdleTimeoutError !== null && (
            <p className="text-xs text-status-error" role="alert">{streamIdleTimeoutError}</p>
          )}
        </div>
        <div className="flex items-center gap-2">
          <Button type="button" variant="secondary" size="sm" onClick={handleTest} disabled={testing || !apiKey || !baseUrl}>
            {testing ? '测试中…' : '测试连接'}
          </Button>
          {testResult && (
            <span className="flex flex-col">
              <span className={testResult.ok ? 'text-xs text-secondary' : 'text-xs text-status-error'}>
                {testResult.message}
              </span>
              {testResult.warning && (
                <span className="text-xs text-status-warning">{testResult.warning}</span>
              )}
            </span>
          )}
        </div>
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={() => setView('select')}>返回</Button>
          <Button type="submit" disabled={saving}>{saving ? '保存中…' : '保存'}</Button>
        </div>
      </form>
    </Dialog>
  );
}
