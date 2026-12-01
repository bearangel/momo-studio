// renderer/src/components/settings/ProviderModelList.tsx
//
// 供应商模型列表管理（P2 Task 6）：
// - 每行：model_id（等宽字体）+ 用途徽标（kind 能力位 T10，紧跟模型名）+ 启用开关 + 上下文窗口（可选，压缩重构 Task 1）+ 思维模式三态控件（Task 9）+ 用途三态覆盖控件（T10）+ 视觉输入开关（多模态 Task 2）+ 删除
// - 「获取模型列表」：fetchModels 拉取远端列表 → 逐个 addModel 幂等入库 → 刷新
// - 「手动添加」：内联输入 model_id → addModel
// - 增删后通过 onChanged 通知父组件刷新左列模型数徽标
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { RefreshCw, Plus } from 'lucide-react';
import { ipc } from '../../ipc/client';
import type { ModelKind, ProviderModel, ReasoningCapability, ThinkingConfig } from '../../ipc/types';
import { cn } from '../../lib/cn';
import { Badge, type BadgeTone } from '../ui/Badge';
import { Checkbox } from '../ui/Checkbox';
import { Button } from '../ui/Button';

/** 用途类别 → 徽标文案（三选一恒显，紧跟模型名） */
const KIND_LABELS: Record<ModelKind, string> = {
  chat: '会话',
  embedding: '向量',
  rerank: '重排',
};

/** 用途类别 → 徽标配色（预览获批定值：会话 neutral / 向量 violet / 重排 accent） */
const KIND_TONES: Record<ModelKind, BadgeTone> = {
  chat: 'neutral',
  embedding: 'violet',
  rerank: 'accent',
};

/** 用途覆盖下拉的选项（auto 哨兵 = 提交 null 清除覆盖回 resolve 链） */
const KIND_OPTIONS: Array<{ value: 'auto' | ModelKind; label: string }> = [
  { value: 'auto', label: '自动' },
  { value: 'chat', label: '会话' },
  { value: 'embedding', label: '向量' },
  { value: 'rerank', label: '重排' },
];

interface Props {
  providerId: string;
  /** 行数变化（添加/删除/拉取）后的回调——父组件用于刷新模型数徽标 */
  onChanged?: () => void;
}

/** 窗口数字的人类可读缩写（placeholder 用） */
function formatTokens(n: number): string {
  if (n >= 1_000_000) {
    const m = (n / 1_000_000).toFixed(1).replace(/\.0$/, '');
    return `${m}M`;
  }
  return `${Math.round(n / 1000)}K`;
}

/** 行内上下文窗口编辑（可选）。空=未知（走内置目录）；正整数=手动覆盖；非法输入回退不提交 */
function ModelWindowInput({
  providerId,
  modelId,
  contextWindow,
  effectiveWindow,
  onError,
}: {
  providerId: string;
  modelId: string;
  contextWindow: number | null;
  effectiveWindow: number | null;
  onError: (msg: string) => void;
}): JSX.Element {
  const [value, setValue] = useState(contextWindow === null ? '' : String(contextWindow));

  const commit = async (raw: string): Promise<void> => {
    const trimmed = raw.trim();
    if (trimmed === '') {
      if (contextWindow !== null) {
        try {
          await ipc.provider.setModelWindow(providerId, modelId, null);
        } catch (err) {
          onError(err instanceof Error ? err.message : String(err));
        }
      }
      return;
    }
    const n = Number(trimmed);
    if (!Number.isInteger(n) || n <= 0 || String(n) !== trimmed) {
      setValue(contextWindow === null ? '' : String(contextWindow));
      return;
    }
    if (n === contextWindow) return;
    try {
      await ipc.provider.setModelWindow(providerId, modelId, n);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <input
      type="text"
      inputMode="numeric"
      aria-label={`上下文窗口 ${modelId}`}
      title="上下文窗口（token，可选）——留空走内置目录"
      value={value}
      onChange={(e) => setValue(e.target.value)}
      onBlur={(e) => void commit(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') e.currentTarget.blur();
      }}
      placeholder={
        contextWindow !== null
          ? formatTokens(contextWindow)
          : effectiveWindow !== null
            ? formatTokens(effectiveWindow)
            : '自动'
      }
      className="w-24 rounded border border-subtle bg-surface-2 px-1.5 py-0.5 text-xs text-secondary font-mono"
    />
  );
}

/** 行内思维模式控件（spec §7.2）：三态 + 档位下拉；提交模型级默认；kind=none 不渲染 */
function ModelThinkingControl({
  providerId,
  modelId,
  capability,
  config,
  onError,
}: {
  providerId: string;
  modelId: string;
  capability: ReasoningCapability;
  config: ThinkingConfig | null;
  onError: (msg: string) => void;
}): JSX.Element | null {
  // 乐观本地态：提交即切换 UI（IPC 成功前档位下拉就须出现）；失败回滚；
  // config 引用变化（父级刷新拉回服务端值）时回归服务端真相
  // 三态哨兵：undefined = 无本地覆盖（显示 config）；null = 已提交「默认」（显示 auto）；
  // ThinkingConfig = 已提交具体配置。把「无覆盖」与「已提交 null」分开，避免选「默认」被 config 覆盖。
  const [override, setOverride] = useState<ThinkingConfig | null | undefined>(undefined);
  const [prevConfig, setPrevConfig] = useState(config);
  if (config !== prevConfig) {
    setPrevConfig(config);
    setOverride(undefined);
  }
  const current = override === undefined ? config : override;
  if (capability.kind === 'none') return null;
  const mode = current?.mode ?? 'auto';
  const effort = current?.effort ?? (capability.kind === 'effort' ? capability.default : null);

  const commit = async (next: ThinkingConfig | null): Promise<void> => {
    setOverride(next);
    try {
      await ipc.provider.setModelThinking(providerId, modelId, next);
    } catch (err) {
      // 回滚到「无覆盖」态——让 UI 跟随服务端 config 而非冻结在用户刚提交的乐观值
      setOverride(undefined);
      onError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <span className="flex items-center gap-1">
      <select
        aria-label={`思维模式 ${modelId}`}
        value={mode}
        onChange={(e) => {
          const v = e.target.value;
          if (v === 'auto') void commit(null);
          else if (v === 'off') void commit({ mode: 'off', effort: null });
          else void commit({ mode: 'on', effort });
        }}
        className="rounded border border-subtle bg-surface-2 px-1 py-0.5 text-xs text-secondary"
      >
        <option value="auto">思维:默认</option>
        <option value="off">思维:关</option>
        <option value="on">思维:开</option>
      </select>
      {capability.kind === 'effort' && mode === 'on' && (
        <select
          aria-label={`思维档位 ${modelId}`}
          value={effort ?? capability.default}
          onChange={(e) => void commit({ mode: 'on', effort: e.target.value })}
          className="rounded border border-subtle bg-surface-2 px-1 py-0.5 text-xs text-secondary"
        >
          {capability.values.map((v) => (
            <option key={v} value={v}>{v}</option>
          ))}
        </select>
      )}
    </span>
  );
}

/**
 * 行内用途三态覆盖控件（kind 能力位 spec §5.3 / T10）：
 * - 显示口径用 `kindOverride`（null → 「自动」），生效值由同行徽标展示（两者可不同）
 * - 提交 'auto' → setModelKind(..., null) 清除覆盖回 resolve 链
 * - 乐观本地态：提交即切换 UI，失败回滚并让父级重拉服务端真相
 * - 三态哨兵同 ModelThinkingControl：undefined=无本地覆盖（显示 kindOverride）；
 *   null=已提交「自动」；ModelKind=已提交具体值——把「无覆盖」与「已提交 null」分开
 */
function ModelKindControl({
  providerId,
  modelId,
  kindOverride,
  onError,
  onCommitted,
}: {
  providerId: string;
  modelId: string;
  kindOverride: ModelKind | null;
  onError: (msg: string) => void;
  /** 提交结束（成功或失败）后让父级重拉——徽标显示的是服务端 resolve 生效值 */
  onCommitted: () => void;
}): JSX.Element {
  const [override, setOverride] = useState<ModelKind | null | undefined>(undefined);
  const [prevOverride, setPrevOverride] = useState(kindOverride);
  if (kindOverride !== prevOverride) {
    setPrevOverride(kindOverride);
    setOverride(undefined);
  }
  const current = override === undefined ? kindOverride : override;

  const commit = async (next: ModelKind | null): Promise<void> => {
    setOverride(next);
    try {
      await ipc.provider.setModelKind(providerId, modelId, next);
    } catch (err) {
      // 回滚到「无覆盖」态——UI 跟随服务端 kindOverride 而非冻结在乐观值
      setOverride(undefined);
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      onCommitted();
    }
  };

  return (
    <select
      aria-label={`用途 ${modelId}`}
      title="用途类别——「自动」按预设/名称正则 resolve；显式覆盖优先"
      value={current ?? 'auto'}
      onChange={(e) => {
        const v = e.target.value;
        // 只有四个选项值；'auto' = 清除覆盖回 resolve，其余为显式覆盖
        if (v === 'auto') void commit(null);
        else if (v === 'chat' || v === 'embedding' || v === 'rerank') void commit(v);
      }}
      className="rounded border border-subtle bg-surface-2 px-1 py-0.5 text-xs text-secondary"
    >
      {KIND_OPTIONS.map((o) => (
        <option key={o.value} value={o.value}>{o.label}</option>
      ))}
    </select>
  );
}

export function ProviderModelList({ providerId, onChanged }: Props) {
  const [models, setModels] = useState<ProviderModel[]>([]);
  const [loading, setLoading] = useState(true);
  const [fetching, setFetching] = useState(false);
  const [adding, setAdding] = useState(false);
  const [newModelId, setNewModelId] = useState('');
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(async () => {
    const list = await ipc.provider.listModels(providerId);
    setModels(list);
  }, [providerId]);

  useEffect(() => {
    setLoading(true);
    setError(null);
    reload().finally(() => setLoading(false));
  }, [reload]);

  const handleToggle = async (m: ProviderModel): Promise<void> => {
    try {
      await ipc.provider.setModelEnabled(providerId, m.modelId, !m.enabled);
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  // 视觉输入能力位（用户覆盖，双向压过预设表，多模态 spec §3.3）
  const handleToggleVision = async (m: ProviderModel): Promise<void> => {
    try {
      await ipc.provider.setModelVision(providerId, m.modelId, !m.vision);
      await reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRemove = async (m: ProviderModel): Promise<void> => {
    try {
      await ipc.provider.removeModel(providerId, m.modelId);
      await reload();
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleFetchAll = async (): Promise<void> => {
    setFetching(true);
    setError(null);
    try {
      // 远端拉取带能力标注（kind / vision 尽力解析）→ 逐个 addModel 透传 hint 落值
      const hints = await ipc.provider.fetchModels(providerId);
      for (const h of hints) {
        await ipc.provider.addModel(providerId, h.id, h);
      }
      await reload();
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setFetching(false);
    }
  };

  const handleAdd = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    const modelId = newModelId.trim();
    if (!modelId) return;
    try {
      await ipc.provider.addModel(providerId, modelId);
      setNewModelId('');
      setAdding(false);
      await reload();
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="rounded-lg border border-subtle bg-surface-1 p-4 flex flex-col gap-2" data-testid="provider-model-list">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm text-primary">模型列表</h3>
        <div className="flex items-center gap-2">
          <button type="button" onClick={handleFetchAll} disabled={fetching}
            className="inline-flex items-center gap-1 text-xs px-2 py-1 rounded border border-subtle text-secondary hover:bg-surface-3 disabled:opacity-50">
            {fetching ? '拉取中…' : <><RefreshCw size={12} strokeWidth={1.75} aria-hidden /> 获取模型列表</>}
          </button>
          <button type="button" onClick={() => setAdding((v) => !v)}
            className="inline-flex items-center gap-1 text-xs px-2 py-1 rounded border border-subtle text-secondary hover:bg-surface-3">
            <Plus size={12} strokeWidth={1.75} aria-hidden /> 手动添加
          </button>
        </div>
      </div>

      {adding && (
        <form onSubmit={handleAdd} className="flex items-center gap-2">
          <input
            value={newModelId}
            onChange={(e) => setNewModelId(e.target.value)}
            placeholder="模型 ID，如 glm-5.3"
            autoFocus
            className="flex-1 rounded border border-subtle bg-surface-2 px-2 py-1 text-sm text-primary font-mono"
          />
          <Button type="submit" size="sm">添加</Button>
          <Button type="button" variant="ghost" size="sm" onClick={() => { setAdding(false); setNewModelId(''); }}>取消</Button>
        </form>
      )}

      {error && <p className="text-xs text-status-error" role="alert">{error}</p>}
      {loading && <p className="text-xs text-tertiary">加载中…</p>}
      {!loading && models.length === 0 && (
        <p className="text-xs text-tertiary">暂无模型。点击「获取模型列表」从 API 拉取，或「手动添加」。</p>
      )}

      <div className="flex flex-col">
        {models.map((m) => (
          <div key={m.modelId}
            className="flex items-center gap-1.5 py-1.5 border-b border-subtle last:border-b-0">
            <Checkbox
              checked={m.enabled}
              onChange={() => void handleToggle(m)}
              aria-label={`启用 ${m.modelId}`}
            />
            {/* 模型名只占自身宽度（不吃满行宽），剩余空间由徽标组之后的 spacer 吸收；
                长名截断（flex-none 会让 truncate 惰性——必须给 max-w 才生效，终审 Minor #3） */}
            <code className={cn('flex-none max-w-[42%] truncate text-xs font-mono', m.enabled ? 'text-primary' : 'text-disabled line-through')}>
              {m.modelId}
            </code>
            {/* 用途徽标紧跟模型名：生效 kind 三选一恒显；视觉徽标只属于会话模型，
                且取能力真相 effectiveVision（列→预设→false），非用户覆盖列 vision */}
            <span className="flex items-center gap-1.5" data-testid={`model-badges-${m.modelId}`}>
              <Badge tone={KIND_TONES[m.kind]}>{KIND_LABELS[m.kind]}</Badge>
              {m.kind === 'chat' && m.effectiveVision && <Badge tone="success">视觉</Badge>}
            </span>
            <span className="flex-1" />
            <ModelWindowInput
              key={`${m.modelId}::${m.contextWindow ?? ''}`}
              providerId={providerId}
              modelId={m.modelId}
              contextWindow={m.contextWindow}
              effectiveWindow={m.effectiveWindow}
              onError={setError}
            />
            <ModelThinkingControl
              providerId={providerId}
              modelId={m.modelId}
              capability={m.reasoning}
              config={m.thinkingJson}
              onError={setError}
            />
            <ModelKindControl
              providerId={providerId}
              modelId={m.modelId}
              kindOverride={m.kindOverride}
              onError={setError}
              onCommitted={() => {
                // 刷新失败必须可见：否则徽标停在旧生效值、用户以为覆盖没生效（终审 Minor #4）
                void reload().catch((err) => setError(err instanceof Error ? err.message : String(err)));
              }}
            />
            {/* 视觉只属于会话模型：非会话行灰化禁用 */}
            <span
              className={cn(
                'flex items-center gap-1',
                m.kind !== 'chat' && 'cursor-not-allowed opacity-[0.45]',
              )}
              title={
                m.kind === 'chat'
                  ? '视觉输入——开启后该模型可接收图片（用户覆盖，优先于预设表）'
                  : m.vision
                    // 停用但勾着（用户覆盖列为真）时说明为什么不生效（终审 Minor #12）
                    ? `该模型为${KIND_LABELS[m.kind]}，视觉设置不生效`
                    : '仅会话模型支持视觉'
              }
            >
              <Checkbox
                checked={m.vision}
                onChange={() => void handleToggleVision(m)}
                disabled={m.kind !== 'chat'}
                className={m.kind !== 'chat' ? 'cursor-not-allowed' : undefined}
                aria-label={`视觉输入 ${m.modelId}`}
              />
              <span className="text-xs text-secondary select-none">视觉</span>
            </span>
            <button type="button" onClick={() => void handleRemove(m)} aria-label={`删除 ${m.modelId}`}
              className="text-xs text-tertiary hover:text-status-error">删除</button>
          </div>
        ))}
      </div>
    </div>
  );
}
