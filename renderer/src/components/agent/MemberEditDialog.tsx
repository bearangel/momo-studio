// renderer/src/components/agent/MemberEditDialog.tsx
//
// 成员统一编辑弹窗：原「更新密钥」与「能力覆盖」两个独立弹窗合并为单一
// 「编辑」入口。v2.2 P4 起 API Key 区移除（key 统一在「设置 → 模型服务」
// 供应商处管理；后端 setMemberApiKeyOverride / keychain 机制保留），改为
// 模型区 + 能力覆盖区。
//
// 模型区 = 成员配置（2026-12-15 成员级模型配置，spec §9.1）——不再是「全局定义属性」：
//   - 跟随定义（无覆盖）：置灰显示定义的模型 +「跟随定义」+「单独设置」
//   - 已单独设置：ProviderModelPicker + ThinkingOverrideControl（编辑成员覆盖的 thinkingJson）
//     +「恢复跟随定义」
//   - 保存：模型有变 → store.setMemberModel（null = 恢复跟随定义），先于 setMemberDeltas；
//     不调 updateDefinition（定义零写入，不影响别的工作空间的同名智能体）
//   - 密钥覆盖归属提示（spec §5.4）：apiKeyOverrideProviderId 与当前生效模型的供应商比对
//
// 壳（agent 配置界面统一 spec 2026-12-03 §3.5）：表单态走 AgentFormDialog 双栏壳（1000px）。
//   - 左栏 = 图标静态（非按钮）+ 名称 / 标识符只读文本行 + 模型区 + 只读提示词
//   - 右栏 = CapabilityPanel mode='override'（default = L1∪allocation、
//     value = applyDeltas 反推，沿用原能力弹窗的加载/合并/保存逻辑）；
//     例外标记（追加 / 已移除）由 deriveOverrideMarkers 按 default 与插件授权基线反推、
//     经 markers 传入，面板只负责画。原「默认（def + workspace）：…」三段提示随 CapabilityTabs
//     一起退场，由面板的图例行取代。
//
// 保存链顺序：模型有变化 → setMemberModel 先于 setMemberDeltas（能力 deltas 的保存链不变）。
// pendingRestart 条件 = deltasChanged && isMemberOnline(member)——只在能力变更时出现：
// 能力随 spawn 定型（预热池持旧配置子进程）要重启；模型走主进程池内重配置、下一轮生效，
// 只改模型不进待重启提示态。
//
// 重启提示：保存成功后若 deltas 有变化且成员在线（经 lib/member-status 判——
// 插件总闸，2026-12-05 设计 R6：所属插件停用而被挂起的成员即使 lastRunning 仍是 true 也不算
// 在线，保存后不给提示、不启停）
// → 弹内提示「需重启才能生效」，用户可选 [立即重启]（stop + start）或
// [稍后]（仅关闭）。提示态替换整个弹窗（仍是普通 Dialog，不走双栏壳）。
//
// v2.1 P3：手写 modal 外壳 → Dialog 原子件（P2 Task 14/15 先例）；旧色阶
// token → 语义 token；待重启态吞掉 Dialog 的 Esc/遮罩关闭（保持原
// 「重启提示期间点遮罩不关闭」语义）。
import { useEffect, useId, useMemo, useState } from 'react';
import { CircleAlert, Smile } from 'lucide-react';
import { ipc } from '../../ipc/client';
import { useAgentStore } from '../../stores/agent.store';
import { useProviderStore } from '../../stores/provider.store';
import { isMemberOnline } from '../../lib/member-status';
import { NO_MODEL_LABEL, modelLabelOf } from '../../lib/session-model-label';
import { cn } from '../../lib/cn';
import { Button } from '../ui/Button';
import { Badge } from '../ui/Badge';
import { Dialog } from '../ui/Dialog';
import { CapabilityPanel } from './CapabilityPanel';
import { AgentFormDialog, ReadOnlyField } from './AgentFormDialog';
import { usePluginTools } from '../../lib/usePluginTools';
import {
  EMPTY_DELTAS,
  applyDeltas,
  computeDeltas,
  computePluginToolGrants,
  defToCapabilities,
  deltasEqual,
  deriveOverrideMarkers,
  effectivePluginGranted,
  mergeDefault,
  type Capabilities,
} from '../../lib/capability-helpers';
import { ProviderModelPicker } from './ProviderModelPicker';
import { ThinkingOverrideControl } from './ThinkingOverrideControl';
import type {
  WorkspaceAgentMember,
  AgentDefinition,
  AssignmentDeltas,
  MemberModelRef,
  ReasoningCapability,
  ThinkingConfig,
} from '../../ipc/types';

interface Props {
  member: WorkspaceAgentMember;
  def: AgentDefinition;
  onClose: () => void;
}

/** 例外标记的插件基线按「无成员覆盖」求值——成员 deltas 取空（规格 §3.5） */
const EMPTY_PLUGIN_DELTAS: Pick<AssignmentDeltas, 'addedPluginTools' | 'removedPluginTools'> = {
  addedPluginTools: [],
  removedPluginTools: [],
};

/** 思维配置逐值相等（mode 与 effort 都比；null 与任何对象不等） */
function sameThinking(a: ThinkingConfig | null, b: ThinkingConfig | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.mode === b.mode && a.effort === b.effort;
}

/** 模型引用逐值相等——「保存时模型有没有变」拿草稿与成员配置比，不与定义比 */
function sameModelRef(a: MemberModelRef | null, b: MemberModelRef | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.providerId === b.providerId &&
    a.modelName === b.modelName &&
    sameThinking(a.thinkingJson, b.thinkingJson)
  );
}

/** 定义的模型名；定义没有模型（供应商为空，如未配置的 builtin）→「未配置」 */
function definitionModelName(def: AgentDefinition): string {
  return def.modelProviderId && def.modelName ? def.modelName : NO_MODEL_LABEL;
}

/**
 * 覆盖密钥归属提示（spec §5.4）：没有覆盖密钥不出；归属与当前生效模型的供应商相同 = 生效中，
 * 不同 = 该密钥不生效（主进程 resolveApiKey 只在供应商一致时才用覆盖密钥）。
 * providerName 把供应商 id 换成显示名（取不到回落 id）。
 */
function apiKeyOverrideHint(
  apiKeyOverrideProviderId: string | null,
  effectiveProviderId: string | null,
  providerName: (id: string) => string,
): { text: string; mismatch: boolean } | null {
  if (!apiKeyOverrideProviderId) return null;
  const owner = providerName(apiKeyOverrideProviderId);
  if (effectiveProviderId === apiKeyOverrideProviderId) {
    return { text: `为 ${owner} 单独设置`, mismatch: false };
  }
  const current = effectiveProviderId
    ? `当前模型使用 ${providerName(effectiveProviderId)}`
    : `当前${NO_MODEL_LABEL}模型`;
  return { text: `已为 ${owner} 单独设置密钥；${current}，该密钥不生效`, mismatch: true };
}

export function MemberEditDialog({ member, def, onClose }: Props) {
  const getMemberDeltas = useAgentStore((s) => s.getMemberDeltas);
  const setMemberDeltasAction = useAgentStore((s) => s.setMemberDeltas);
  const setMemberModelAction = useAgentStore((s) => s.setMemberModel);
  const stopMember = useAgentStore((s) => s.stopMember);
  const startMember = useAgentStore((s) => s.startMember);
  const providers = useProviderStore((s) => s.providers);
  const loadProviders = useProviderStore((s) => s.loadProviders);

  // ---- 模型区（成员配置，spec 2026-12-15 §9.1）----
  // 草稿两态：跟随定义（不写模型）/ 单独设置（写成员覆盖）。初值取成员此刻的配置；
  // 「恢复跟随定义」只改草稿，保存才落库。弹窗每次打开重新挂载，不需要随 props 重置。
  const [overriding, setOverriding] = useState(member.modelOverride != null);
  const initialModel = member.modelOverride ?? member.effectiveModel ?? null;
  const [modelProviderId, setModelProviderId] = useState(initialModel?.providerId ?? '');
  const [modelName, setModelName] = useState(initialModel?.modelName ?? '');
  const [modelCapability, setModelCapability] = useState<ReasoningCapability | null>(null);
  const [thinkingJson, setThinkingJson] = useState<ThinkingConfig | null>(initialModel?.thinkingJson ?? null);

  /** 「单独设置」从成员此刻的生效模型起步（含思维配置）：一个值都不改就保存 = 行为不变 */
  const startOverride = (): void => {
    const effective = member.effectiveModel ?? null;
    setModelProviderId(effective?.providerId ?? '');
    setModelName(effective?.modelName ?? '');
    setThinkingJson(effective?.thinkingJson ?? null);
    setOverriding(true);
  };
  /** 回到跟随定义的草稿（保存时写 null = 恢复跟随定义） */
  const restoreFollow = (): void => setOverriding(false);

  // 跟随定义时显示的模型：成员此刻没有覆盖 → 生效模型就是定义的模型（成员清单带出的现算值；
  // 空串 / null 都显示「未配置」）；「恢复跟随定义」的草稿 → 成员此刻的生效模型还是它自己的覆盖，要看定义
  const followModelName = member.modelOverride
    ? definitionModelName(def)
    : modelLabelOf(member.effectiveModel);

  // 密钥覆盖归属提示要把供应商 id 换成显示名；跟随态不挂 picker（它在挂载时才拉供应商列表），
  // 所以有覆盖密钥时按需拉一次。取名失败只是回落显示 id，不让它打断弹窗。
  const apiKeyOverrideProviderId = member.apiKeyOverrideProviderId ?? null;
  useEffect(() => {
    if (!apiKeyOverrideProviderId) return;
    void loadProviders().catch(() => undefined);
  }, [apiKeyOverrideProviderId, loadProviders]);
  const providerNameOf = (id: string): string => providers.find((p) => p.id === id)?.name ?? id;
  const keyHint = apiKeyOverrideHint(
    apiKeyOverrideProviderId,
    member.effectiveModel?.providerId ?? null,
    providerNameOf,
  );

  // ---- 能力覆盖区 ----
  // def 默认能力（Layer 1，不含 workspace allocation）
  const defCaps = useMemo(() => defToCapabilities(def), [def]);

  // default = Layer1 ∪ Layer2 合集（override 模式的「无成员覆盖」基准）
  const [defaultCaps, setDefaultCaps] = useState<Capabilities>(defCaps);
  // 当前勾选值（最终生效集，override 模式的 value）
  const [value, setValue] = useState<Capabilities>(defCaps);
  // 弹窗打开时加载的 deltas 快照（保存时判断是否产生新变化）
  const [initialDeltas, setInitialDeltas] = useState<AssignmentDeltas>(EMPTY_DELTAS);

  // ---- 插件工具覆盖区（功能全面性规则：builtin 只读对象的管理通道）----
  const { data: pluginTools } = usePluginTools(member.workspaceId);
  const [pluginDeltas, setPluginDeltas] = useState<Pick<AssignmentDeltas, 'addedPluginTools' | 'removedPluginTools'>>({
    addedPluginTools: [],
    removedPluginTools: [],
  });
  // 授权模型（spec 2026-10-21 §6 + 2026-11-04 def 声明纳入）：勾=授权行；
  // 生效=(授权基线 ∪ added)−(removed ∪ def禁)。授权基线 = ws allocation 的
  // plugin: refs ∪ def.defaultTools 的 plugin: refs——def 声明（插件预置 agent
  // 如 office-pro 声明自身工具）开箱即授权，与 electron spawn 侧授权集、
  // MCP/Skill「定义声明是合法授权通道」语义三方对齐。
  const [allocCaps, setAllocCaps] = useState<Capabilities>({ tools: [], mcps: [], skills: [] });
  const pluginToolList = useMemo(() => pluginTools ?? [], [pluginTools]);
  const pluginFullNames = useMemo(() => pluginToolList.map((t) => t.fullName), [pluginToolList]);
  const defDenied = useMemo(() => def.deniedTools ?? [], [def.deniedTools]);
  const grantBase = useMemo(
    () => [
      ...allocCaps.tools.filter((t) => t.startsWith('plugin:')),
      ...(def.defaultTools ?? []).map((t) => t.ref).filter((ref) => ref.startsWith('plugin:')),
    ],
    [allocCaps, def.defaultTools],
  );
  // 当前生效授权集（面板的 pluginChecked）
  const pluginChecked = useMemo(
    () => effectivePluginGranted(defDenied, pluginDeltas, grantBase, pluginFullNames),
    [defDenied, pluginDeltas, grantBase, pluginFullNames],
  );
  // 例外标记的插件基线 = 无成员覆盖时的授权集（成员 deltas 取空；已扣除定义级 denied，
  // 所以被禁的名字不会被判成「已在此移除」）
  const pluginBaseline = useMemo(
    () => effectivePluginGranted(defDenied, EMPTY_PLUGIN_DELTAS, grantBase, pluginFullNames),
    [defDenied, grantBase, pluginFullNames],
  );
  const handlePluginToggle = (changed: string, on: boolean): void => {
    setPluginDeltas((prev) => computePluginToolGrants(def.deniedTools ?? [], prev, changed, on));
  };

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // 保存成功 + 成员运行中 + 模型/deltas 有变化 → 进入「待重启」提示态
  const [pendingRestart, setPendingRestart] = useState(false);

  // 初次挂载：并行拉 allocation + deltas，合并 default 后反推 value
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      setLoading(true);
      setError(null);
      try {
        const [alloc, deltas] = await Promise.all([
          ipc.allocation.get(member.workspaceId),
          getMemberDeltas(member.instanceId),
        ]);
        if (cancelled) return;
        const merged = mergeDefault(defCaps, alloc);
        setDefaultCaps(merged);
        setAllocCaps({ tools: alloc.tools ?? [], mcps: alloc.mcps ?? [], skills: alloc.skills ?? [] });
        setInitialDeltas(deltas);
        setValue(applyDeltas(merged, deltas));
        setPluginDeltas({
          addedPluginTools: deltas.addedPluginTools ?? [],
          removedPluginTools: deltas.removedPluginTools ?? [],
        });
      } catch (err) {
        if (!cancelled) setError((err as Error).message);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [member.workspaceId, member.instanceId, defCaps, getMemberDeltas]);

  async function handleSave(): Promise<void> {
    setSaving(true);
    setError(null);
    try {
      // 模型变更写成员配置（spec 2026-12-15 §7.1）：拿草稿与成员配置比（不与定义比）——
      // 只落该成员，不动定义；先于能力 deltas，与原保存链顺序一致
      const draftModel: MemberModelRef | null = overriding
        ? { providerId: modelProviderId, modelName, thinkingJson }
        : null;
      const modelChanged = !sameModelRef(draftModel, member.modelOverride ?? null);
      if (modelChanged) {
        // 校验只针对单独设置态——跟随定义的草稿是 null（恢复跟随定义），不是缺值
        if (overriding && (!draftModel?.providerId || !draftModel?.modelName)) {
          setError('请选择模型供应商与模型');
          return;
        }
        await setMemberModelAction(member.instanceId, draftModel);
      }
      const base = computeDeltas(value, defaultCaps);
      const newDeltas: AssignmentDeltas = {
        ...base,
        addedPluginTools: pluginDeltas.addedPluginTools,
        removedPluginTools: pluginDeltas.removedPluginTools,
      };
      await setMemberDeltasAction(member.instanceId, newDeltas);
      const deltasChanged = !deltasEqual(newDeltas, initialDeltas);
      setInitialDeltas(newDeltas);
      // 待重启提示只在能力变更时出现（能力随 spawn 定型）；模型走池内重配置、下一轮生效，不需要重启
      if (deltasChanged && isMemberOnline(member)) {
        setPendingRestart(true);
      } else {
        onClose();
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  }

  async function handleRestartNow(): Promise<void> {
    setSaving(true);
    setError(null);
    try {
      const ws = await ipc.workspace.get(member.workspaceId);
      await stopMember(member.instanceId);
      if (ws) {
        await startMember(member, ws.id);
      }
      onClose();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  }

  // 待重启提示态吞掉 Dialog 的 Esc/遮罩关闭（原手写弹窗此态点遮罩不关闭，防误关重启提示）
  const handleDialogClose = pendingRestart ? () => undefined : onClose;

  /** 例外标记：相对 default（L1 ∪ L2）与插件授权基线反推，随勾选实时重算 */
  const markers = useMemo(
    () => deriveOverrideMarkers({ value, defaultValue: defaultCaps, pluginChecked, pluginBaseline }),
    [value, defaultCaps, pluginChecked, pluginBaseline],
  );
  const promptId = useId();
  const title = `编辑成员：${def.iconEmoji} ${def.name}`;

  // 待重启提示态：替换整个弹窗（不走双栏壳），文案与按钮原样保留（规格 §3.5 / R22）
  if (pendingRestart) {
    return (
      <Dialog open onClose={handleDialogClose} title={title} width={560}>
        <div className="flex flex-col gap-3">
          <div className="text-sm text-secondary">
            已保存。该智能体正在运行，<span className="text-accent-600 dark:text-accent-300">需重启</span>才能生效。
          </div>
          {/* D16（验收报告）：「稍后」生效语义——能力随 spawn 定型（预热池持旧配置
              子进程），无「下次派发自动拾取」链路；人话注明生效时机。模型不进这个提示态
              （2026-12-15：模型走池内重配置、下一轮生效） */}
          <div className="text-xs text-tertiary">
            选「稍后」：运行期间继续使用当前配置；新配置在该成员下次启动时生效（成员行「停止 → 启动」，或重启应用后自动启用）。
          </div>
          {error && <div className="text-status-error text-sm">{error}</div>}
          <div className="flex gap-2 justify-end">
            <Button variant="ghost" type="button" onClick={onClose} disabled={saving}>
              稍后
            </Button>
            <Button type="button" onClick={() => void handleRestartNow()} disabled={saving}>
              {saving ? '重启中…' : '立即重启'}
            </Button>
          </div>
        </div>
      </Dialog>
    );
  }

  return (
    <AgentFormDialog
      title={title}
      onClose={onClose}
      left={
        <>
          {/* 图标 emoji 为用户数据（iconEmoji 字段值照渲染，豁免禁 emoji 规则）；成员编辑不改图标，
              与可改的弹窗同一 40px 方框、但不是按钮 */}
          <div className="flex items-start gap-2">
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
          {/* 模型区 = 成员配置（spec 2026-12-15 §9.1）：与能力区解耦，不依赖 allocation，
              可在加载中即时渲染（picker 自理 listModels）。 */}
          <div className="flex flex-col gap-3" data-testid="member-model-block">
            <div className="flex items-center justify-between gap-2">
              <span className="text-sm leading-[21px] text-secondary">模型</span>
              {overriding ? (
                <span className="flex items-center gap-2">
                  <Badge tone="neutral">已单独设置</Badge>
                  <Button variant="ghost" size="sm" type="button" onClick={restoreFollow} disabled={saving}>
                    恢复跟随定义
                  </Button>
                </span>
              ) : (
                <Button variant="ghost" size="sm" type="button" onClick={startOverride} disabled={saving}>
                  单独设置
                </Button>
              )}
            </div>
            {overriding ? (
              <>
                <ProviderModelPicker
                  providerId={modelProviderId}
                  modelId={modelName}
                  onProviderChange={setModelProviderId}
                  onModelChange={(id) => {
                    setModelName(id);
                    // 换模型即重置覆盖，防旧模型档位残留（含换供应商联动清空）；成员层留空 =
                    // 跟随模型级，不继承定义的思维配置（spec §5.2）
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
            ) : (
              // 跟随定义：置灰显示定义的模型，不可改（要改先点「单独设置」）
              <div
                data-testid="member-model-following"
                className="flex w-full items-center gap-2 rounded-md border border-subtle bg-surface-2 py-2 pl-3 pr-3 text-[13px] text-tertiary"
              >
                <span className="truncate">{followModelName}</span>
                <Badge tone="neutral" className="ml-auto shrink-0">
                  跟随定义
                </Badge>
              </div>
            )}
            {keyHint && (
              // 覆盖密钥归属（spec §5.4）：生效中 = 说明；归属与当前生效模型的供应商不同 = 警示
              <p
                role={keyHint.mismatch ? 'alert' : 'note'}
                data-testid="member-api-key-hint"
                className={cn(
                  'flex items-start gap-1 text-xs',
                  keyHint.mismatch ? 'text-status-warning' : 'text-tertiary',
                )}
              >
                {keyHint.mismatch && (
                  <CircleAlert size={12} strokeWidth={1.75} aria-hidden className="mt-0.5 shrink-0" />
                )}
                <span>{keyHint.text}</span>
              </p>
            )}
          </div>
          {/* 系统提示词：定义级属性，成员编辑只读、留作上下文（规格 §3.5 裁定 R6） */}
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
      }
      right={
        loading ? (
          <div className="text-sm text-tertiary">加载中…</div>
        ) : (
          // 能力覆盖区（2026-11-04：插件工具并入工具 tab）；面板挂载时 value 已是终值——
          // 目录的初始选中按挂载那一刻的勾选定格。成员编辑是相对默认的覆盖：不传 quickFill。
          <CapabilityPanel
            mode="override"
            workspaceId={member.workspaceId}
            value={value}
            onChange={(next) => setValue(next)}
            pluginTools={pluginToolList}
            pluginChecked={pluginChecked}
            onPluginToggle={handlePluginToggle}
            markers={markers}
          />
        )
      }
      footer={
        // 加载中不出按钮（与换壳前一致）
        loading ? undefined : (
          <>
            {error && <span className="mr-auto self-center text-sm text-status-error">{error}</span>}
            <Button variant="ghost" type="button" onClick={onClose} disabled={saving}>
              取消
            </Button>
            <Button type="button" onClick={() => void handleSave()} disabled={saving}>
              {saving ? '保存中…' : '保存'}
            </Button>
          </>
        )
      }
    />
  );
}
