// renderer/src/components/settings/DefaultModelSettings.tsx
//
// 默认模型面板（P2 Task 7 建立，T8 按用途过滤）：
// 四张卡（lucide 图标：会话 / 多模态 / 向量 / 重排），每卡两个联动下拉：
// provider（provider.store 列表）→ model（该 provider 的 enabled ProviderModel 列表）。
// 选 provider 时拉 ipc.provider.listModels；选中后保存走 ipc.settings.updateGlobal 写 DefaultModelRef。
// 清除按钮：把对应字段设为 undefined（updateGlobalSettings 的 spread 合并后 JSON.stringify
// 会丢弃该键，从而清空 kv_store 中的条目）。
//
// kind 能力位（spec 2026-12-01 §7.1）：
// - 候选按用途硬过滤（不置灰混排）：会话 = chat；多模态 = chat ∧ effectiveVision；
//   向量 = embedding；重排 = rerank；下拉下方给「已按用途隐藏 N 个不适用模型」。
// - 未配置字段在全部供应商范围内按用途派生默认（供应商 + 模型一起定）；无候选 → 模型留空。
// - 已保存值不满足过滤（含模型行已删除）：该值不得作为 option 出现，下拉显示为空 + 警示行，
//   保存禁用；global_settings 原值保留至用户主动保存新值或清除（不静默删数据）。
import { useCallback, useEffect, useState } from 'react';
import {
  ArrowLeftRight, CircleAlert, Dna, Eye, Library, MessageSquare, type LucideIcon,
} from 'lucide-react';
import { ipc } from '../../ipc/client';
import { useProviderStore } from '../../stores/provider.store';
import type { DefaultModelRef, GlobalSettings, ProviderModel } from '../../ipc/types';
import { EmptyState } from '../ui/EmptyState';
import { Select } from '../ui/Select';
import { Button } from '../ui/Button';

/** 卡片用途：决定候选过滤口径（kind 能力位 spec §7.1） */
type Purpose = 'chat' | 'multimodal' | 'embedding' | 'rerank';

interface CardSpec {
  icon: LucideIcon;
  title: string;
  desc: string;
  field: keyof Pick<
    GlobalSettings,
    'defaultChatModel' | 'defaultMultimodalModel' | 'defaultEmbeddingModel' | 'defaultRerankModel'
  >;
  purpose: Purpose;
  /** 该用途无候选时下拉的占位文案 */
  emptyPlaceholder: string;
  /** 该用途无候选时的说明行（全局口径） */
  emptyHint: string;
}

const CARDS: CardSpec[] = [
  {
    icon: MessageSquare,
    title: '会话模型',
    desc: 'agent 未配置时使用；任务标题生成等系统用途',
    field: 'defaultChatModel',
    purpose: 'chat',
    emptyPlaceholder: '暂无可用会话模型',
    emptyHint: '暂无可用会话模型——去模型服务添加，或切换有会话模型的供应商',
  },
  {
    icon: Eye,
    title: '多模态模型',
    desc: '图片 / 文件理解（会话内附件）',
    field: 'defaultMultimodalModel',
    purpose: 'multimodal',
    emptyPlaceholder: '暂无可用多模态模型',
    emptyHint: '暂无可用多模态模型——去模型服务添加支持视觉的模型，或切换有多模态模型的供应商',
  },
  {
    icon: Dna,
    title: '向量模型',
    desc: '知识库文档向量化用；当前版本暂无功能消费，配置先行',
    field: 'defaultEmbeddingModel',
    purpose: 'embedding',
    emptyPlaceholder: '暂无可用向量模型',
    emptyHint: '暂无可用向量模型——去模型服务添加（如 embedding-3），或切换有向量模型的供应商',
  },
  {
    icon: ArrowLeftRight,
    title: '重排模型',
    desc: '知识库检索结果重排用；当前版本暂无功能消费，配置先行',
    field: 'defaultRerankModel',
    purpose: 'rerank',
    emptyPlaceholder: '暂无可用重排模型',
    emptyHint: '暂无可用重排模型——去模型服务添加（如 gte-rerank-v2），或切换有重排模型的供应商',
  },
];

type PicksMap = Record<string, DefaultModelRef | undefined>;
type ModelsMap = Record<string, ProviderModel[]>;

/** 本卡用途的候选过滤（kind 生效值；多模态另加视觉生效位） */
function matchesPurpose(m: ProviderModel, purpose: Purpose): boolean {
  switch (purpose) {
    case 'chat':
      return m.kind === 'chat';
    case 'multimodal':
      return m.kind === 'chat' && m.effectiveVision;
    case 'embedding':
      return m.kind === 'embedding';
    case 'rerank':
      return m.kind === 'rerank';
  }
}

/** 供应商的启用模型 */
function enabledModelsOf(models: ModelsMap, providerId: string): ProviderModel[] {
  return (models[providerId] ?? []).filter((m) => m.enabled);
}

export function DefaultModelSettings() {
  const { providers, loadProviders } = useProviderStore();
  const [picks, setPicks] = useState<PicksMap>({});
  const [modelsByProvider, setModelsByProvider] = useState<ModelsMap>({});
  const [savingField, setSavingField] = useState<string | null>(null);
  const [savedField, setSavedField] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // 一次性初始化：拉供应商 + 全部供应商的模型列表 + 已保存字段，
  // 未配置字段按用途跨供应商派生默认（供应商 + 模型一起定）；无候选则模型留空。
  // initDone flag 保证只跑一次（避免 providers 后续 store 更新重置 picks）。
  // try/catch 包裹 IPC 副作用：loadProviders / settings.getGlobal / provider.listModels，
  // 任一失败均暴露到 error 横幅，与 About 组件同模式；initDone 仍标记（避免一直重试，
  // 错误由用户在面板上看到后手动重渲染触发重试——后续如需重试按钮可在此接入）。
  const [initDone, setInitDone] = useState(false);
  useEffect(() => {
    if (initDone) return;
    void (async () => {
      try {
        await loadProviders();
        const providersList = useProviderStore.getState().providers;
        const g: GlobalSettings = await ipc.settings.getGlobal();
        const savedRefs: PicksMap = {
          defaultChatModel: g.defaultChatModel,
          defaultMultimodalModel: g.defaultMultimodalModel,
          defaultEmbeddingModel: g.defaultEmbeddingModel,
          defaultRerankModel: g.defaultRerankModel,
        };
        // 预拉全部供应商的模型列表（供跨供应商按用途派生）+ 已保存字段的 provider
        // （已保存的 provider 可能不在供应商列表里——仍尝试拉取以免回显断档）
        const needList = new Set<string>(providersList.map((p) => p.id));
        for (const ref of Object.values(savedRefs)) {
          if (ref) needList.add(ref.providerId);
        }
        const entries = await Promise.all(
          Array.from(needList).map(async (pid) => [pid, await ipc.provider.listModels(pid)] as const),
        );
        const models = Object.fromEntries(entries) as ModelsMap;
        setModelsByProvider(models);
        // 派生初始 picks：已保存字段直接用（不满足用途过滤时由渲染层落警示态）；
        // 未配置字段在全部供应商范围内找首个启用候选，无候选则供应商落首个供应商、模型留空
        const next: PicksMap = {};
        for (const card of CARDS) {
          const saved = savedRefs[card.field];
          if (saved) {
            next[card.field] = saved;
            continue;
          }
          let derived: DefaultModelRef | undefined;
          for (const p of providersList) {
            const hit = enabledModelsOf(models, p.id).find((m) => matchesPurpose(m, card.purpose));
            if (hit) {
              derived = { providerId: p.id, modelId: hit.modelId };
              break;
            }
          }
          const firstProvider = providersList[0];
          next[card.field] = derived
            ?? (firstProvider ? { providerId: firstProvider.id, modelId: '' } : undefined);
        }
        setPicks(next);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setInitDone(true);
      }
    })();
  }, [loadProviders, initDone]);

  const handleProviderChange = useCallback(async (card: CardSpec, providerId: string) => {
    // 先拉模型列表（若未缓存），再按本卡用途回填首个候选：该供应商无该用途候选则模型留空。
    const fillModel = (models: ProviderModel[]): void => {
      const first = models.filter((m) => m.enabled).find((m) => matchesPurpose(m, card.purpose));
      setPicks((prev) => ({
        ...prev,
        [card.field]: { providerId, modelId: first?.modelId ?? '' },
      }));
    };
    const cached = modelsByProvider[providerId];
    if (cached) {
      fillModel(cached);
      return;
    }
    void ipc.provider.listModels(providerId).then((list) => {
      setModelsByProvider((cur) => ({ ...cur, [providerId]: list }));
      fillModel(list);
    });
  }, [modelsByProvider]);

  const handleModelChange = useCallback((field: string, modelId: string) => {
    setPicks((prev) => {
      const cur = prev[field];
      if (!cur) return prev;
      return { ...prev, [field]: { providerId: cur.providerId, modelId } };
    });
  }, []);

  const handleSave = useCallback(async (field: keyof GlobalSettings, ref: DefaultModelRef | undefined) => {
    setSavingField(field);
    setSavedField(null);
    setError(null);
    try {
      await ipc.settings.updateGlobal({ [field]: ref } as Partial<GlobalSettings>);
      setSavedField(field);
      setTimeout(() => setSavedField((s) => (s === field ? null : s)), 2000);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSavingField(null);
    }
  }, []);

  const handleClear = useCallback((field: keyof GlobalSettings) => {
    setPicks((prev) => ({ ...prev, [field]: undefined }));
    void handleSave(field, undefined);
  }, [handleSave]);

  const noProviders = providers.length === 0;

  return (
    <div className="space-y-4 max-w-[560px]">
      <h2 className="text-base text-primary">默认模型</h2>
      <p className="text-sm text-secondary">智能体未显式配置模型时的 fallback 与系统内部用途。四类各选「供应商 + 模型」。</p>

      {error && <p className="text-xs text-status-error" role="alert">{error}</p>}

      {noProviders && (
        <EmptyState
          icon={Library}
          title="暂无供应商，先在模型服务添加供应商。"
          role="status"
        />
      )}

      <div className="flex flex-col gap-3">
        {CARDS.map((card) => {
          const pick = picks[card.field];
          const enabledModels = pick ? enabledModelsOf(modelsByProvider, pick.providerId) : [];
          const candidates = enabledModels.filter((m) => matchesPurpose(m, card.purpose));
          // 隐藏计数：该供应商 enabled 模型中不满足本卡用途的数量（含 kind / 视觉不符）
          const hiddenCount = enabledModels.length - candidates.length;
          // 该用途无候选（供应商有 / 没有启用模型都算）
          const noCandidates = !!pick && candidates.length === 0;
          // 已保存 / 当前值不在过滤后候选中（含模型行已删除）→ 警示态；选项保持纯净不含该值
          const invalidPick = !!pick && pick.modelId !== ''
            && !candidates.some((m) => m.modelId === pick.modelId);
          // 已保存值停用 ≠ 不适用：该行仍在库（含全量行，不止启用候选）里但 enabled=false——
          // 警示文案必须指向「停用」，否则用户会以为模型用途错了（终审 Minor #2）
          const savedRow = pick
            ? (modelsByProvider[pick.providerId] ?? []).find((m) => m.modelId === pick.modelId)
            : undefined;
          const savedDisabled = invalidPick && !!savedRow && !savedRow.enabled;
          const showEmpty = noCandidates && !invalidPick;
          const Icon = card.icon;
          return (
            <div key={card.field} className="rounded-lg border border-subtle bg-surface-1 p-4"
              data-testid={`dm-card-${card.field}`}>
              <div className="flex items-center gap-2 mb-3">
                <Icon size={16} strokeWidth={1.75} aria-hidden className="shrink-0" />
                <span className="text-sm font-medium text-primary">{card.title}</span>
                {card.desc && (
                  <span className="text-[11px] text-tertiary ml-auto text-right max-w-[64%]">{card.desc}</span>
                )}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-[1fr_1.4fr] gap-2">
                <label className="text-[11px] text-secondary">
                  供应商
                  <Select
                    aria-label="供应商"
                    value={pick?.providerId ?? ''}
                    onChange={(e) => void handleProviderChange(card, e.target.value)}
                    disabled={providers.length === 0}
                    className="mt-1"
                  >
                    {providers.length === 0 && <option value="" disabled>请先添加供应商</option>}
                    {providers.map((p) => (
                      <option key={p.id} value={p.id}>{p.name}</option>
                    ))}
                  </Select>
                </label>
                <label className="text-[11px] text-secondary">
                  模型
                  <Select
                    aria-label="模型"
                    value={invalidPick ? '' : (pick?.modelId ?? '')}
                    onChange={(e) => handleModelChange(card.field, e.target.value)}
                    disabled={!pick || noCandidates}
                    className="mt-1"
                  >
                    {!pick && <option value="" disabled>先选择供应商</option>}
                    {invalidPick && <option value="" disabled>请重新选择模型</option>}
                    {showEmpty && <option value="" disabled>{card.emptyPlaceholder}</option>}
                    {candidates.map((m) => (
                      <option key={m.modelId} value={m.modelId}>{m.modelId}</option>
                    ))}
                  </Select>
                </label>
              </div>

              {hiddenCount > 0 && (
                <p className="text-[11px] text-tertiary mt-2">已按用途隐藏 {hiddenCount} 个不适用模型</p>
              )}

              {showEmpty && (
                <p className="text-[11px] text-tertiary mt-2">{card.emptyHint}</p>
              )}

              {invalidPick && (
                <p className="text-[11px] text-status-warning mt-2 flex items-start gap-1">
                  <CircleAlert size={12} strokeWidth={1.75} aria-hidden className="mt-0.5 shrink-0" />
                  <span>
                    {savedDisabled
                      ? `已保存的模型 ${pick.modelId} 已停用，请到模型服务启用或重新选择`
                      : `已保存的模型 ${pick.modelId} 不适用于此用途，请重新选择`}
                  </span>
                </p>
              )}

              <div className="flex items-center gap-2 mt-3">
                <span className="flex-1" />
                <Button type="button" variant="ghost" size="sm" disabled={!pick} onClick={() => handleClear(card.field)}>
                  清除
                </Button>
                <Button
                  type="button"
                  size="sm"
                  disabled={!pick || !pick.modelId || invalidPick || savingField === card.field}
                  onClick={() => void handleSave(card.field, pick)}
                >
                  {savingField === card.field ? '保存中…' : '保存'}
                </Button>
                {savedField === card.field && <span className="text-xs text-status-success">已保存</span>}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
