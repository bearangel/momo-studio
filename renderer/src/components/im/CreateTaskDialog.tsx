// renderer/src/components/im/CreateTaskDialog.tsx
//
// 任务创建弹窗（B 子系统 B7；v29 扩展目标三选 + 循环预设；M2.1 T8 扩展单/批量与执行位置）。
//   - 模式 seg（头部）：单任务（标题/描述/委派目标/分组/优先级/循环/计划开始）/
//     批量（多行任务书 textarea，每行一任务书，空行跳过；S2 合同字段集=任务书+执行位置）
//   - 执行位置区（传 workspaceName 才渲染）：RunRoutingField 三 radio 卡行（守门降级
//     见该组件）；外派模式（group/node）下本地委派字段退场——S2 单任务合同只留
//     标题/任务书/执行位置
//   - 提交分流：local → 本机批量走单 IPC task:createBatch（M3.3 替换逐行循环，
//     per-item union 错误展示沿用既有 per-line UI）；单任务 local 走既有
//     ipc.task.create（标题支持同款 `::` 依赖后缀）；group/node →
//     ipc.hub.submitRoutedTask（hub 无批量通道，逐行循环保持——每次提交重跑调度）。
//     M4.3 起外派路径同样解析 `::` 后缀（M3.3 裁定翻转——建链后任务 blocked，
//     派发受主进程闸管制：blocked 拒绝人话回显，依赖完成后待派发卡重试放行）
//   - `::` 依赖行语法（M3.3 spec §2.2 最小面）：`标题 :: T-1,T-2` 双冒号+逗号分隔，
//     可省略——无后缀行解析零变化（测试锁）；单任务模式用同输入框后缀语法，
//     无新控件（P2 口径：纯输入语法扩展，无布局语言变化——spec 定稿授权）
//   - preset 预填：从 agent inline 建议或会话内按钮触发时传入已知字段
//   - open=false 时 return null（hooks 仍在调用顺序中，符合 React 规则）
//   - M5.3 X3 外派「执行方式」（spec §5.2/§5.4/§5.5，预览定值清单为合同）：
//     单 agent（默认，仅一行 hint）/ 团队协作（本 ws 团队下拉 + leader chip）。
//     指定节点 → 成员覆盖预检（本地同名镜像成员名近似，绿/黄字）；组内调度 →
//     协议落后节点黄字（routingPrecheck nodeCaps 数据源）。黄字一律不拦提交，
//     协议门红字仅出现在主进程派发闸失败 toast；团队提交随载荷 teamId（主进程
//     展开成员快照 + 版本闸）。批量模式同款执行方式区（整批统一团队，逐行随载荷；
//     用户 2026-10-31 裁定追加，覆盖原 spec 票桶「批量不提供」与预览条款 8）
// v2.1：外壳收敛 Dialog 原子件；表单控件换 Input/Select；textarea 无原子件走 token 类。
// 插件总闸（spec 2026-12-05-plugin-master-switch-agents R6）：「委派目标」候选只列可用成员。预填的
// 指派对象（preset.assigneeAgentId）可能因此不在候选里（所属插件停用 / 已不存在的成员）——候选到货后
// 回落为「不指派」，让显示与表单值一致；只针对来自预填、用户还没动过的值。
// 任务看板 UI 优化（spec 2026-12-15 §4）：单任务分支改 840px 双栏——Dialog 内容区经 bodyClassName
// 改成定高 600px 的壳（overflow-hidden，自己不滚），form 即栅格：左栏承载全部表单字段（栏内滚动，
// 滚动条槽 D2 落在这里）、右栏描述撑满整高。字段状态机零改动，只动布局容器。批量分支套同一双栏壳
//（§4.3）：左栏 = 执行位置（含批量并发超限提示行）→ peer 优先级 / 执行方式区，右栏 = 批量任务书整高；
// 无路由入口（不传 workspaceName）切批量时左栏渲染项为空，弹窗回落 520 单列（R5），切回单任务恢复 840。
import { useEffect, useId, useRef, useState, type ChangeEvent, type FormEvent, type ReactNode } from 'react';
import { TriangleAlert, Users, X } from 'lucide-react';
import { ipc } from '../../ipc/client';
import type { PermissionTier, RoutingPrecheckResult, TaskCreateBatchResult, TaskRouting, WorkspaceAgentMember } from '../../ipc/types';
import { rpcErrorMessage } from '../../lib/rpc-error';
import { availableMembers } from '../../lib/member-status';
import { useGroupStore } from '../../stores/group.store';
import { useHubStore } from '../../stores/hub.store';
import { useTaskStore } from '../../stores/task.store';
import { Dialog } from '../ui/Dialog';
import { Button } from '../ui/Button';
import { Input } from '../ui/Input';
import { Select } from '../ui/Select';
import { Segmented } from '../ui/Segmented';
import { RecurrenceField } from '../task-board/RecurrenceField';
import { RunRoutingField } from '../workgroup/RunRoutingField';
import { showToast } from '../ui/Toast';

interface CreateTaskDialogProps {
  open: boolean;
  onClose: () => void;
  onCreated: (taskId: string) => void;
  workspaceId: string;
  /**
   * 工作空间名（M2.1 T8 执行位置守门 + 外派载荷 workspaceName）。
   * 未传 = 不渲染执行位置区，弹窗行为与 T8 前完全一致（会话内入口等无路由场景）
   */
  workspaceName?: string;
  /** 预填字段（从 agent inline 建议或会话内按钮触发时） */
  preset?: {
    title?: string;
    description?: string;
    sourceSessionId?: string;
    sourceMessageId?: string;
    assigneeAgentId?: string;
  };
  /**
   * 分组默认值（看板选中分组时传入，TaskBoardView 的 activeGroupId 已带
   * 悬空守卫）；'' / null / 未传 = 默认「不分组」。primitive 入 deps——
   * 不放 preset（对象身份每渲染变，会连带重置其余表单字段）
   */
  defaultGroupId?: string | null;
}

type Priority = 'low' | 'medium' | 'high';
type TargetKind = 'none' | 'agent' | 'team' | 'session';
type CreateMode = 'single' | 'batch';
/** M5.3 外派执行方式：单 agent（默认）/ 团队协作 */
type ExecMode = 'agent' | 'team';

/** 团队执行下拉消费的团队子集（Team 契约字段：leader chip + 成员覆盖预检） */
interface DelegationTeam {
  id: string;
  name: string;
  leaderInstanceId: string;
  members: Array<{ instanceId: string; agentName: string }>;
}

/**
 * 指定节点成员覆盖预检数据（spec §5.4 本地零 hub RPC）：
 *   - idle：未就绪（非团队态 / 查询中），不出预检注
 *   - none：本地库无同名镜像（或查询失败）→ 覆盖未知态黄字
 *   - ok：镜像成员名集合，团队名单 ⊆ 该集合 → 绿字，缺谁列谁 → 黄字
 */
type MirrorCoverage = { status: 'idle' } | { status: 'none' } | { status: 'ok'; names: string[] };

/**
 * 团队派发协议门槛 minor（与 electron 侧 momo-hub-protocol
 * TEAM_DELEGATION_REQUIRED_MINOR=9 单源对齐；hub 协议 1.9.0 起认 team 段。
 * renderer 不依赖该包，此处双写并锚定单源——升级协议时两处同步；
 * export 供 CreateTaskDialog.test 机械锁（===9 对齐 electron pin test 防漂移）。
 */
export const TEAM_DELEGATION_REQUIRED_MINOR = 9;

/**
 * 任务生命周期 v2 两段式门槛 minor（与 electron 侧 momo-hub-protocol
 * TASK_HITL_REQUIRED_MINOR=11 单源对齐——双写锚定同上；export 供机械锁）。
 */
export const TASK_HITL_REQUIRED_MINOR = 11;

/** 节点是否支持两段式提交（minor ≥ 门槛；缺省/空/异形视为旧——与主进程
 *  dispatch-submit.ts twoPhaseDelegationActive 同口径，黄字预检与派发门不漂移） */
function supportsTwoPhase(protoVer: string | undefined): boolean {
  if (protoVer === undefined || protoVer === '') return false;
  const m = /^(\d+)\.(\d+)(?:\.\d+)?$/.exec(protoVer.trim());
  if (!m) return false;
  return Number(m[2]) >= TASK_HITL_REQUIRED_MINOR;
}

/** 节点是否支持团队派发（minor ≥ 门槛；缺省/空/异形视为旧——与主进程
 *  dispatch-submit.ts supportsTeamDelegation 同口径，黄字预检与提交闸不漂移） */
function supportsTeamDelegation(protoVer: string | undefined): boolean {
  if (protoVer === undefined || protoVer === '') return false;
  const m = /^(\d+)\.(\d+)(?:\.\d+)?$/.exec(protoVer.trim());
  if (!m) return false;
  return Number(m[2]) >= TEAM_DELEGATION_REQUIRED_MINOR;
}

// ── M3.3 `::` 依赖行语法解析（spec §2.2 最小面，批量行与单任务标题共用）────────

/** 任务 id 形状：T-<seq>（本地建行与 worker 镜像行统一落此形状） */
const TASK_ID_RE = /^T-\d+$/;
/** 依赖后缀分隔符（`标题 :: T-1,T-2`）——lastIndexOf 取末次出现，标题内含
 *  C++ 风格 `::`（如 std::vector）不被误切 */
const DEPS_SEP = '::';

export interface ParsedTaskLine {
  title: string;
  /** 依赖任务 id 列表；行内无合法 `::` 后缀时空数组 */
  dependsOn: string[];
}

/**
 * 解析一行任务书：`标题 :: T-1,T-2` → { title, dependsOn }。
 * 后缀可省略——不含合法后缀的行（无 `::` / 后缀空 / 依赖项非 T-id 形状 / 标题段空）
 * 一律整行原样为标题、dependsOn 空，**解析结果与扩展前完全一致**（零变化锁）。
 */
export function parseTaskLine(line: string): ParsedTaskLine {
  const trimmed = line.trim();
  const idx = trimmed.lastIndexOf(DEPS_SEP);
  if (idx === -1) return { title: trimmed, dependsOn: [] };
  const title = trimmed.slice(0, idx).trim();
  const depIds = trimmed
    .slice(idx + DEPS_SEP.length)
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '');
  if (title === '' || depIds.length === 0 || !depIds.every((id) => TASK_ID_RE.test(id))) {
    return { title: trimmed, dependsOn: [] };
  }
  return { title, dependsOn: depIds };
}

export function CreateTaskDialog({ open, onClose, onCreated, workspaceId, workspaceName, preset, defaultGroupId }: CreateTaskDialogProps) {
  // 表单 id（F4，2026-12-09）：按钮行在 Dialog 的 footer 里（不随内容滚动），
  // footer 的提交按钮经 form 属性关联到下面的 <form>
  const formId = useId();
  const [mode, setMode] = useState<CreateMode>('single');
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [priority, setPriority] = useState<Priority>('medium');
  const [assigneeAgentId, setAssigneeAgentId] = useState<string | null>(null);
  // 来自预填、用户还没动过的指派对象（null = 没有这种值）。候选只列可用成员，预填的成员可能不在
  // 其中——候选到货后据此回落为「不指派」（见打开 effect 里 listMembers 的 then）。用户一动委派
  // 目标（类型或成员）就清掉：回落只针对预填值，不替用户做主
  const untouchedPresetAssigneeRef = useRef<string | null>(null);
  const [scheduledAt, setScheduledAt] = useState<string>('');
  const [assignments, setAssignments] = useState<Array<{ instanceId: string; agentName: string }>>([]);
  const [submitting, setSubmitting] = useState(false);
  const [targetKind, setTargetKind] = useState<TargetKind>('none');
  const [targetTeamId, setTargetTeamId] = useState('');
  const [targetSessionId, setTargetSessionId] = useState('');
  // 循环规则 cron 化（Task 12）：唯一循环状态，只由 RecurrenceField 的 onChange 写入。
  // 不能在打开的重置 effect 里再写——组件与弹窗在同一次提交里挂载，子组件的挂载回调
  // 先于父组件的 effect 执行，先写入的值会被随后执行的重置覆盖；关闭时清零（见下方 effect）。
  // value 传 recurrence.rule（2026-12-08 控制会话裁定 2）：打开时它刚被清零、等价于 null
  //（新建没有既存规则）；单任务 ↔ 批量往返字段重挂时把用户上一次回传的规则传回去，
  // 合法的选择原样恢复——不完整 / 非法的选择规则为 null，回来是「不重复」，可接受
  const [recurrence, setRecurrence] = useState<{ rule: string | null; error: string | null }>({
    rule: null,
    error: null,
  });
  // D8 验收策略（2026-11-19）：循环缺省自动验收（巡检零打扰），单次缺省人工；
  // 用户显式改过后不再随循环规则联动覆盖
  const [acceptancePolicy, setAcceptancePolicy] = useState<'auto' | 'manual'>('manual');
  const [policyTouched, setPolicyTouched] = useState(false);
  // onChange 中转（新建弹窗专属）：验收联动（定值 V47）——用户没显式选过验收方式时，
  // 规则非空 → 自动、为空 → 人工。联动只按 next.rule 与 policyTouched 计算，无按调用
  // 次数计的副作用（React.StrictMode 开发模式下挂载那次回调连发两次，结果幂等）
  const setRecurrenceLinked = (next: { rule: string | null; error: string | null }): void => {
    setRecurrence(next);
    if (!policyTouched) setAcceptancePolicy(next.rule !== null ? 'auto' : 'manual');
  };
  const [teams, setTeams] = useState<DelegationTeam[]>([]);
  // M5.3 X3：外派执行方式（单 agent 默认）+ 团队下拉选中值 + 成员覆盖预检数据
  const [execMode, setExecMode] = useState<ExecMode>('agent');
  const [delegationTeamId, setDelegationTeamId] = useState('');
  const [mirrorCoverage, setMirrorCoverage] = useState<MirrorCoverage>({ status: 'idle' });
  const [sessions, setSessions] = useState<Array<{ id: string; title: string }>>([]);
  const [groupId, setGroupId] = useState('');
  const [batchText, setBatchText] = useState('');
  const [batchError, setBatchError] = useState<string | null>(null);
  // 本机单任务提交失败的人话错误（F4 修复环第 2 轮，2026-12-09 复审）：这条路径没有
  // toast 兜底，错误进 footer 的错误位常驻显示；再次提交 / 切换模式 / 重新打开时清除
  const [singleLocalError, setSingleLocalError] = useState<string | null>(null);
  // M2.2 P2-2：目标并发上限预检口径（本机委派设置——各节点自管，leader 只能以
  // 本机设置近似；拉取失败静默降级缺省 2，不阻塞弹窗）
  const [maxConcurrent, setMaxConcurrent] = useState(2);
  const [routing, setRouting] = useState<TaskRouting>({ mode: 'local' });
  const [permissionTier, setPermissionTier] = useState<PermissionTier>('confirm');
  const [precheck, setPrecheck] = useState<RoutingPrecheckResult | null>(null);
  const groups = useGroupStore((s) => s.groups);
  const loadGroups = useGroupStore((s) => s.load);
  // B3（hub 侧预检黄字）：hub 版本可见面——hub.store 在弹窗上下文可能未 init
  // （看板未开过则无人接线，DelegatedTaskCard 先例），弹窗开着且有外派路由时
  // 拉起订阅+快照；关闭释放
  const hubProtoVer = useHubStore((s) => s.status?.hubProtoVer ?? null);

  const routingAvailable = workspaceName !== undefined && workspaceName !== '';
  const remoteRouting = routing.mode !== 'local';
  // 批量 + 无路由入口（spec 2026-12-15 §4.3 / R5）：会话内入口不传 workspaceName，切到批量时左栏的渲染项
  // 为空——弹窗回落 520 单列（栅格塌一列）、批量任务书全宽整高；切回单任务恢复 840 双栏。判定只在这里算
  // 一次，Dialog 的 width 与表单的栅格 / 单列同吃这一个值。「批量 + 有路由但选本机执行」不回落
  //（routingAvailable 为真，左栏有执行位置——回落只看有没有路由入口，不看路由选项）
  const batchFallback = mode === 'batch' && !routingAvailable;
  // 1.10.0 平行草稿分流（spec 2026-11-05 §5.1）：routing 组为 peer 时提交形态切换
  // ——只带 title/description/priority + draft:true（hub peer 白名单互斥编排键），
  // 执行方式区退场、不传 teamId/permissionTier；批量同口径（整批统一优先级）
  const selectedPrecheckGroup =
    routing.mode !== 'local' ? precheck?.groups.find((g) => g.groupId === routing.groupId) : undefined;
  const peerDraft = remoteRouting && routing.mode === 'node' && selectedPrecheckGroup?.mode === 'peer';
  const priorityNum = priority === 'high' ? 10 : priority === 'medium' ? 5 : 1;
  // peer 草稿目标必须已绑定（RunRoutingField 已禁选未绑定项——此处提交闸兜底，
  // 防值残留：预检刷新后目标行翻未绑定）
  const peerTargetUnbound =
    peerDraft &&
    selectedPrecheckGroup?.members.find((m) => m.nodeId === (routing.mode === 'node' ? routing.targetNodeId : ''))
      ?.bound !== true;
  const batchLines = batchText.split('\n').map((l) => l.trim()).filter((l) => l !== '');
  const batchCount = batchLines.length;

  useEffect(() => {
    if (!open || !routingAvailable) return;
    return useHubStore.getState().init();
  }, [open, routingAvailable]);

  useEffect(() => {
    if (!open) return;
    setMode('single');
    setTitle(preset?.title ?? '');
    setDescription(preset?.description ?? '');
    setAssigneeAgentId(preset?.assigneeAgentId ?? null);
    untouchedPresetAssigneeRef.current = preset?.assigneeAgentId ?? null;
    setPriority('medium');
    setScheduledAt('');
    // preset.assigneeAgentId 预填时目标类型直接进 agent 分支，保持旧预填体验
    setTargetKind(preset?.assigneeAgentId ? 'agent' : 'none');
    setTargetTeamId('');
    setTargetSessionId('');
    setGroupId(defaultGroupId ?? '');
    setBatchText('');
    setBatchError(null);
    setSingleLocalError(null);
    setRouting({ mode: 'local' });
    setPermissionTier('confirm');
    setPrecheck(null);
    setExecMode('agent');
    setDelegationTeamId('');
    setMirrorCoverage({ status: 'idle' });
    // 预检失败降级仅本机（守门在 RunRoutingField；提交不受阻）
    if (routingAvailable && workspaceName) {
      void ipc.hub
        .routingPrecheck({ workspaceName })
        .then(setPrecheck)
        .catch(() => setPrecheck({ mirrored: false, groups: [] }));
      void ipc.hub
        .getDelegationSettings()
        .then((s) => setMaxConcurrent(s.maxConcurrent))
        .catch(() => {});
    }
    // 分组选项与 taskGroup.list 'exclude' 口径一致（只列活跃组）；失败静默——
    // 下拉只剩「不分组」，不阻塞建任务
    void loadGroups(workspaceId).catch(() => {});
    // 「委派目标」候选只列可用成员（选择类界面不列所属插件在本工作空间停用的智能体，插件总闸 R6）
    ipc.agent.listMembers(workspaceId).then((list: WorkspaceAgentMember[]) => {
      const candidates = availableMembers(list).map((a) => ({ instanceId: a.instanceId, agentName: a.agentName }));
      setAssignments(candidates);
      // 预填的指派对象不在可用候选里（所属插件停用 / 已不存在的成员）→ 回落为「不指派」：显示与
      // 表单值一致，用户可以自己再选。只针对来自预填、用户还没动过的值（读 ref 的当前值，不看
      // 闭包——期间弹窗重跑过加载或用户动过，都不是这个值了）；连 targetKind 一起回落，否则会
      // 停在「类型是 agent、目标为空」被校验拦住
      const presetId = untouchedPresetAssigneeRef.current;
      if (presetId !== null && !candidates.some((c) => c.instanceId === presetId)) {
        untouchedPresetAssigneeRef.current = null;
        setAssigneeAgentId(null);
        setTargetKind('none');
      }
    });
    // M5.3：teams 保留 leader/成员面（执行方式团队下拉的 chip 与覆盖预检消费）
    ipc.team.list(workspaceId).then((list) =>
      setTeams(
        list.map((t) => ({
          id: t.id,
          name: t.name,
          leaderInstanceId: t.leaderInstanceId,
          members: t.members.map((m) => ({ instanceId: m.instanceId, agentName: m.agentName })),
        })),
      ),
    );
    ipc.session.list(workspaceId).then((list) => setSessions(list.map((s) => ({ id: s.id, title: s.title }))));
  }, [open, preset, workspaceId, workspaceName, loadGroups, defaultGroupId, routingAvailable]);

  // 关闭清零：recurrence 只由组件 onChange 写入（打开的重置 effect 不碰它）；弹窗关闭即
  // 卸载（!open 时 return null），重新打开组件重挂载、回调按初值重来——这里清掉的是
  // 关闭瞬间的残值，不跨开合泄漏。value={recurrence.rule} 之后这道清零是唯一防止上一次
  // 会话的规则漏进下一次「新建任务」的闸。
  // 打开的重置 effect 中途重跑（依赖 preset / defaultGroupId 等变化）时，标题、路由、模式
  // 都回缺省，循环规则（连同随它联动的验收方式）保留——这是有意的：循环规则只由组件
  // 回调写、只在关闭时清。
  // acceptancePolicy / policyTouched 一并清（评审补锁，存量问题）：两者原本从不重置，
  // 用户显式选过一次后「动过」标记跨开合常驻，下一次打开联动永久失效——本弹窗的验收
  // 联动正建在它上面
  useEffect(() => {
    if (open) return;
    setRecurrence({ rule: null, error: null });
    setAcceptancePolicy('manual');
    setPolicyTouched(false);
  }, [open]);

  // M5.3 成员覆盖预检数据面（spec §5.4 本地零 hub RPC）：外派单任务 × 团队协作 ×
  // 指定节点时，本地库按名找镜像 workspace（镜像与源同名）→ 其成员名集合作为
  // 目标节点镜像覆盖面的本地近似（目标可能本地自建同名成员，故黄字不拦提交）。
  // 路由或执行方式切换即重查（cancelled 旗防过期回写）。
  useEffect(() => {
    if (!open || !workspaceName || !remoteRouting || execMode !== 'team' || routing.mode !== 'node') {
      return;
    }
    let cancelled = false;
    setMirrorCoverage({ status: 'idle' });
    ipc.workspace
      .list()
      .then((list) => {
        if (cancelled) return;
        const mirror = list.find((w) => w.name === workspaceName);
        if (!mirror) {
          setMirrorCoverage({ status: 'none' });
          return;
        }
        return ipc.agent.listMembers(mirror.id).then((members) => {
          if (!cancelled) setMirrorCoverage({ status: 'ok', names: members.map((m) => m.agentName) });
        });
      })
      .catch(() => {
        // 查询失败与无镜像同口径（覆盖未知态黄字，不拦提交）
        if (!cancelled) setMirrorCoverage({ status: 'none' });
      });
    return () => {
      cancelled = true;
    };
  }, [open, workspaceName, remoteRouting, execMode, routing.mode]);

  if (!open) return null;

  // team/session 已选类型但未选具体对象时不可提交（按钮禁用 + submit 双保险）；
  // M5.3：外派团队执行未选团队并入同口径；peer 草稿无执行方式（团队编排互斥）
  const delegationTeamMissing = remoteRouting && !peerDraft && execMode === 'team' && delegationTeamId === '';
  const targetMissing =
    (targetKind === 'team' && !targetTeamId) ||
    (targetKind === 'session' && !targetSessionId) ||
    delegationTeamMissing;

  // 用户动了委派目标（类型或成员）：预填值从此作废，候选到货后的回落不再替用户做主
  const handleTargetKindChange = (e: ChangeEvent<HTMLSelectElement>): void => {
    untouchedPresetAssigneeRef.current = null;
    setTargetKind(e.target.value as TargetKind);
  };
  const handleAssigneeChange = (e: ChangeEvent<HTMLSelectElement>): void => {
    untouchedPresetAssigneeRef.current = null;
    setAssigneeAgentId(e.target.value || null);
  };

  const submitSingleRemote = async (): Promise<void> => {
    if (!workspaceName) return;
    // M4.3：外派单任务同款 `::` 后缀解析（与本地单任务/批量同源 parseTaskLine）
    const parsed = parseTaskLine(title.trim());
    try {
      const result = await ipc.hub.submitRoutedTask({
        workspaceId,
        workspaceName,
        title: parsed.title,
        ...(description.trim() !== '' ? { description: description.trim() } : {}),
        ...(peerDraft
          ? // 1.10.0 平行草稿载荷：仅三键 + draft 标记（hub peer 白名单——编排键
            // 互斥；跨节点 T-id 依赖无意义，dependsOn 不随行）
            { draft: true, priority: priorityNum }
          : {
              ...(parsed.dependsOn.length > 0 ? { dependsOn: parsed.dependsOn } : {}),
              // M5.3：团队执行随载荷 teamId（主进程展开成员快照 + 版本闸）；单 agent
              // 缺省不带键（payload 零变化回归）
              ...(execMode === 'team' && delegationTeamId !== '' ? { teamId: delegationTeamId } : {}),
              permissionTier,
            }),
        routing,
      });
      onCreated(result.task.id);
      onClose();
    } catch (err) {
      // M4.3 派发闸拒绝（blocked 人话）/ 路由校验拒绝在此回显——此前该路径
      // rejection 无兜底（unhandled，弹窗悬挂）；行已建链时任务保留待处理卡
      showToast(`创建外派任务失败: ${(err as Error).message}`);
    }
  };

  const submitSingleLocal = async (): Promise<void> => {
    const priorityNum = priority === 'high' ? 10 : priority === 'medium' ? 5 : 1;
    // M3.3：单任务标题支持同款 `::` 依赖后缀（无新控件，P2 口径——spec §2.2
    // 定稿授权）；无后缀标题 payload 零变化（不带 dependsOn 键）
    const parsed = parseTaskLine(title.trim());
    try {
      const created = await ipc.task.create({
        workspaceId,
        title: parsed.title,
        ...(parsed.dependsOn.length > 0 ? { dependsOn: parsed.dependsOn } : {}),
        description,
        priority: priorityNum,
        sourceSessionId: preset?.sourceSessionId ?? null,
        sourceMessageId: preset?.sourceMessageId ?? null,
        assigneeAgentId: targetKind === 'agent' ? assigneeAgentId : null,
        targetTeamId: targetKind === 'team' ? targetTeamId || null : null,
        targetSessionId: targetKind === 'session' ? targetSessionId || null : null,
        // 组件归一后的规则串（不重复为 null）；error 非空时提交已被 canSubmit 拦下
        recurrenceRule: recurrence.rule,
        scheduledAt: scheduledAt ? new Date(scheduledAt).getTime() : null,
        groupId: groupId === '' ? undefined : groupId,
        // D8：显式选择（含推断缺省的联动值）随任务落库
        autoAccept: acceptancePolicy === 'auto',
      });
      onCreated(created.id);
      onClose();
    } catch (err) {
      // 本机单任务失败（F4 修复环第 2 轮）：此前没有 catch——未处理的 rejection 让界面
      // 毫无反馈。错误写进 footer 的错误位（常驻可见），弹窗不关，改后重试
      setSingleLocalError(err instanceof Error ? err.message : String(err));
    }
  };

  const submitBatch = async (): Promise<void> => {
    if (routing.mode === 'local' || !workspaceName) {
      // 本机批量：单 IPC task:createBatch（M3.3 替换逐行循环，语义等价——部分成功
      // 允许 + per-line 错误展示沿用现有 UI）。items 保持用户输入顺序原样传递：
      // 主进程逐项顺序落库，批内先行项可被后续行依赖（先行落库后行校验即通过）。
      // 无依赖行 payload 形状与旧逐行 task.create 零变化（不带 dependsOn 键）
      const items = batchLines.map((line) => {
        const parsed = parseTaskLine(line);
        return parsed.dependsOn.length > 0
          ? { workspaceId, title: parsed.title, dependsOn: parsed.dependsOn }
          : { workspaceId, title: parsed.title };
      });
      let result: TaskCreateBatchResult;
      try {
        result = await useTaskStore.getState().createBatch(items);
      } catch (err) {
        // 整批 rejection（超 50 上限等）→ 等价全失败：不关窗，错误在场供修改重试
        setBatchError((err as Error).message);
        return;
      }
      const failures = result.results.flatMap((r) =>
        r.ok ? [] : [{ line: batchLines[r.index] ?? '', message: r.error }],
      );
      const okIds = result.results.flatMap((r) => (r.ok ? [r.task.id] : []));
      if (failures.length > 0) {
        const summary = `${failures.length} 个任务创建失败：${failures
          .map((f) => `「${f.line}」${f.message}`)
          .join('；')}`;
        if (okIds.length === 0) {
          setBatchError(summary);
          return; // 全失败：不关窗不回调，错误行在场供修改后重试
        }
        showToast(summary);
      }
      // 批量只回调一次（末次成功任务），不逐任务开详情抽屉；全失败已在上方 return
      onCreated(okIds[okIds.length - 1] ?? '');
      onClose();
      return;
    }
    // 外派路由批量：hub 无批量通道（spec 裁定协议零改），保持逐行顺序提交——
    // group 路由每次重跑 least-busy（依次派给空闲节点，S2 批量 hint）。
    // M4.3：逐行 `::` 后缀解析（与本地批量同源 parseTaskLine）；blocked 行建链
    // 后被主进程派发闸拒 → per-line 失败展示（行保留待处理，依赖完成后重试派发）
    let lastId = '';
    let successCount = 0;
    const failures: Array<{ line: string; message: string }> = [];
    for (const line of batchLines) {
      const parsed = parseTaskLine(line);
      try {
        const result = await ipc.hub.submitRoutedTask({
          workspaceId,
          workspaceName,
          title: parsed.title,
          ...(peerDraft
            ? { draft: true, priority: priorityNum }
            : {
                ...(parsed.dependsOn.length > 0 ? { dependsOn: parsed.dependsOn } : {}),
                // M5.3 批量团队：整批统一团队，逐行随 teamId（主进程逐行展开快照 + 版本闸）
                ...(execMode === 'team' && delegationTeamId !== '' ? { teamId: delegationTeamId } : {}),
                permissionTier,
              }),
          routing,
        });
        lastId = result.task.id;
        successCount += 1;
      } catch (err) {
        // hub 通道（M4.1 coded）：剥 `[code]` 传输前缀后入失败清单
        failures.push({ line, message: rpcErrorMessage(err) });
      }
    }
    if (failures.length > 0) {
      const summary = `${failures.length} 个任务创建失败：${failures
        .map((f) => `「${f.line}」${f.message}`)
        .join('；')}`;
      if (successCount === 0) {
        setBatchError(summary);
        return; // 全失败：不关窗不回调，错误行在场供修改后重试
      }
      showToast(summary);
    }
    // 批量只回调一次（末次成功任务），不逐任务开详情抽屉；全失败不回调
    onCreated(lastId);
    onClose();
  };

  // 循环规则报错只拦「载荷带 recurrenceRule」的提交路径（2026-12-08 控制会话裁定 1）：
  // 建载荷的代码里只有 submitSingleLocal（单任务 × 本机）带该字段；批量与外派
  // （submitBatch / submitSingleRemote）不带，字段卸载后的报错残值不波及它们
  const recurrenceErrorBlocksSubmit =
    mode === 'single' && !(remoteRouting && routingAvailable) && recurrence.error !== null;

  const handleSubmit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (submitting) return;
    // 再次提交先清上一次的本机单任务失败提示（失败路径会重新写入；成功后弹窗关闭）
    setSingleLocalError(null);
    if (mode === 'batch') {
      if (batchCount === 0 || delegationTeamMissing) return;
      setSubmitting(true);
      try {
        await submitBatch();
      } finally {
        setSubmitting(false);
      }
      return;
    }
    if (!title.trim() || targetMissing || recurrenceErrorBlocksSubmit) return;
    setSubmitting(true);
    try {
      if (remoteRouting && routingAvailable) {
        await submitSingleRemote();
      } else {
        await submitSingleLocal();
      }
    } finally {
      setSubmitting(false);
    }
  };

  const canSubmit =
    (mode === 'batch' ? batchCount > 0 && !delegationTeamMissing : Boolean(title.trim()) && !targetMissing) &&
    !peerTargetUnbound &&
    !recurrenceErrorBlocksSubmit;
  const submitLabel =
    mode === 'batch' && batchCount > 0 ? `创建 ${batchCount} 个任务` : '创建任务';

  // ── M5.3 团队执行预检（spec §5.4：黄字一律不拦提交；协议门红字拒提交仅出现在
  // 主进程派发闸失败 toast，不在表单内）——预览定值清单条款 4/5/6 ──
  const selectedTeam = execMode === 'team' ? teams.find((t) => t.id === delegationTeamId) : undefined;


  const warnBar = (text: string): ReactNode => (
    <div className="flex items-start gap-1.5 rounded-md bg-status-warning-tint px-2.5 py-2 text-xs leading-relaxed text-status-warning">
      <TriangleAlert size={14} strokeWidth={1.75} aria-hidden className="mt-0.5 shrink-0" />
      <span className="break-words">{text}</span>
    </div>
  );

  const teamPrecheckNote: ReactNode = (() => {
    if (mode !== 'single' || !remoteRouting || !selectedTeam) return null;
    if (routing.mode === 'node') {
      if (mirrorCoverage.status === 'idle') return null;
      if (mirrorCoverage.status === 'none') {
        return warnBar(
          `本地无 ${workspaceName} 镜像，无法预检成员覆盖——目标节点若未镜像将被拒收`,
        );
      }
      const memberNames = selectedTeam.members.map((m) => m.agentName);
      const mirrorSet = new Set(mirrorCoverage.names);
      const missing = memberNames.filter((n) => !mirrorSet.has(n));
      if (missing.length === 0) {
        return (
          <p className="text-xs leading-relaxed text-status-success">
            {`✓ ${memberNames.length} 名成员在目标节点镜像中全部可解析`}
          </p>
        );
      }
      return warnBar(
        `目标节点镜像缺 ${missing.length} 名成员：${missing.join('、')}——若对方本地也无这些 agent，任务将被拒收（保留待处理可重试）`,
      );
    }
    if (routing.mode === 'group' && precheck !== null) {
      if (precheck.nodeCaps === undefined) {
        // 旧 hub / 数据源缺席：无法判定，兜底黄字
        return warnBar('无法获取组内节点版本，若含旧节点任务将被拒');
      }
      const caps = precheck.nodeCaps;
      const online =
        precheck.groups.find((g) => g.groupId === routing.groupId)?.members.filter((m) => m.online) ??
        [];
      const laggards = online
        .map((m) => ({ name: m.name, ver: caps.find((c) => c.nodeId === m.nodeId)?.protoVer }))
        .filter((x) => !supportsTeamDelegation(x.ver));
      if (laggards.length === 0) return null;
      return warnBar(
        `组内 ${laggards.length} 个节点版本过旧（${laggards
          .map((x) => `${x.name}·协议 ${x.ver ?? '未知'}`)
          .join('、')}），团队任务不会派给它；全员落后时提交将被拒`,
      );
    }
    return null;
  })();

  // S8 版本门预检黄字（spec 2026-11-13 §8.5）：单 agent 指定节点派发、目标
  // 协议 <1.11/未知 → 按旧语义完成（对方完成即验收，无两段式提交）——黄字
  // 不拦提交（与团队预检同纪律；组内调度目标由提交时调度决定，无法预判不提示）
  // S9（B3）补「任一侧」：worker 过关后查 hub 侧——hub 版本可见（hub.store
  // hubProtoVer，本弹窗上方 effect 已接线）且 <1.11 时同样降级旧语义（干预/
  // 提交事件不转发）。未知（null=未连接/未协商）不提示：主进程派发门才是
  // 权威判定，预检黄字宁缺勿误。
  const hitlPrecheckNote: ReactNode = (() => {
    if (mode !== 'single' || !remoteRouting || peerDraft) return null;
    if (execMode !== 'agent' || routing.mode !== 'node' || precheck === null) return null;
    const ver = precheck.nodeCaps?.find((c) => c.nodeId === routing.targetNodeId)?.protoVer;
    if (!supportsTwoPhase(ver)) {
      const memberName = precheck.groups
        .find((g) => g.groupId === routing.groupId)
        ?.members.find((m) => m.nodeId === routing.targetNodeId)?.name;
      return warnBar(
        `目标节点 ${memberName ?? routing.targetNodeId} 协议 ${ver ?? '未知'} 低于 1.11——任务将按旧语义完成（对方完成即验收，无两段式提交）`,
      );
    }
    if (hubProtoVer !== null && !supportsTwoPhase(hubProtoVer)) {
      return warnBar(
        `hub 协议 ${hubProtoVer} 低于 1.11——任务将按旧语义完成（对方完成即验收，无两段式提交）`,
      );
    }
    return null;
  })();

  // ── M5.3 执行方式区（单/批共用）：权限档位之下、表单尾部（预览条款 7）；
  //    批量分支同款渲染（用户 2026-10-31 裁定，覆盖原条款 8）──
  const executionModeSection = (
    <>
<div className="flex flex-col gap-2.5">
                <div className="flex items-center gap-2.5">
                  <span className="text-sm text-secondary">执行方式</span>
                  <Segmented
                    options={[
                      { value: 'agent', label: '单 agent' },
                      { value: 'team', label: '团队协作' },
                    ]}
                    value={execMode}
                    onChange={(v) => setExecMode(v)}
                    aria-label="执行方式"
                  />
                </div>
                {execMode === 'agent' ? (
                  <>
                    <p className="text-xs leading-relaxed text-tertiary">
                      任务落到目标节点后由单个 agent 处理（默认 agent，或按 agent 指定）
                    </p>
                    {hitlPrecheckNote}
                  </>
                ) : (
                  <>
                    <Select
                      label="团队"
                      value={delegationTeamId}
                      onChange={(e) => setDelegationTeamId(e.target.value)}
                    >
                      {teams.length === 0 ? (
                        <option value="">暂无团队（≥2 成员的团队才可协作）</option>
                      ) : (
                        <>
                          <option value="">请选择团队</option>
                          {teams.map((t) => (
                            <option key={t.id} value={t.id}>
                              {t.name}
                            </option>
                          ))}
                        </>
                      )}
                    </Select>
                    {selectedTeam && (
                      <span className="inline-flex w-fit items-center gap-1.5 rounded-full bg-status-violet-tint px-2.5 py-0.5 text-xs text-status-violet">
                        <Users size={14} strokeWidth={1.75} aria-hidden />
                        {`leader：${
                          selectedTeam.members.find(
                            (m) => m.instanceId === selectedTeam.leaderInstanceId,
                          )?.agentName ?? '未知'
                        } · 提交时展开为成员名单快照`}
                      </span>
                    )}
                    {teamPrecheckNote}
                  </>
                )}
              </div>
    </>
  );

  // ── 批量任务书（label + 整高 textarea，spec 2026-12-15 §4.3）：有路由入口的批量落右栏，无路由入口
  //    回落单列时是表单的直属子项（全宽整高）。flex-1 + min-h-0 取代旧 min-h-[104px]——框吃满 label 之下
  //    的整高，行数多时框内滚动。Preflight 给 textarea 的纵向拉伸手柄在这里拉不动（flex 主轴尺寸由 flex
  //    定，拖出来的 inline height 不生效——真 Chromium 实测），留着是个死控件，一并关掉（与单任务右栏的
  //    描述框同款）。label→框间距 4px 同样与单任务右栏同款（预览 .field 的 gap，两个右栏的共同合同）：只由
  //    容器的 gap-1 给，textarea 不带旧的 mt-1——带上会叠加成 8px，切「单任务 ↔ 批量」时框顶边跳 4px ──
  const batchSheet = (
    <>
      <label htmlFor="create-task-batch" className="text-sm text-secondary">
        批量任务书 · 每行一个任务
      </label>
      <textarea
        id="create-task-batch"
        value={batchText}
        onChange={(e) => setBatchText(e.target.value)}
        autoFocus
        className="w-full flex-1 min-h-0 resize-none rounded border border-subtle bg-surface-2 px-3 py-2 text-[12px] leading-[1.75] text-primary focus:border-focus focus:outline-none"
      />
    </>
  );

  // 内容区壳（任务看板 UI 优化 spec 2026-12-15 §4.1）：经 bodyClassName 覆盖 Dialog 默认的
  // flex-1 / overflow-auto——定高 600px、自己不滚（overflow-hidden），滚动下沉到左栏。
  // 覆盖成 flex-initial（0 1 auto）：Dialog 默认的 flex-1 留不得，换成 flex-none 也不行
  // （真 Chromium 实测，证据 .superpowers/sdd/2026-12-15-task-board-ui/task-5-evidence/）：
  //   - 留 flex-1（basis 0%）：弹窗高度不定，栅格的 h-full 无处解析 → 栅格涨到内容高、左栏不滚；
  //   - 换 flex-none（不收缩）：窗口内容区高 ≤ 762px（1366×768 屏的最大化窗口、应用最小窗口
  //     960×600 都在此列）时壳仍占 600px，footer 被顶出弹窗盒与视口——F4「按钮常驻可见」回归。
  // flex-initial 基准 600：放得下时定高，放不下时收缩——footer 始终在视口内，收缩量由左栏滚动
  // 与描述框变矮吸收。
  // 滚动条槽（F4 / D2）不在这里带：壳带槽会在右侧多出 8px 空槽，槽随滚动容器落左栏
  //（Dialog 原子件不全局加，1000px 双栏壳同理）
  return (
    <Dialog
      open
      onClose={onClose}
      title={mode === 'single' ? '新建任务' : '批量新建'}
      width={batchFallback ? 520 : 840}
      bodyClassName="flex-initial h-[600px] overflow-hidden min-h-0 flex flex-col"
      headerExtra={
        <>
          <Segmented
            options={[
              { value: 'single', label: '单任务' },
              { value: 'batch', label: '批量' },
            ]}
            value={mode}
            onChange={(v) => {
              setMode(v);
              // 切换创建模式时清掉本机单任务失败提示（错误位只在单任务模式显示，
              // 切回时不露出上一次的旧错误）
              setSingleLocalError(null);
            }}
            aria-label="创建模式"
          />
          <button
            type="button"
            aria-label="关闭"
            onClick={onClose}
            className="flex h-6 w-6 items-center justify-center rounded text-tertiary transition-colors hover:bg-surface-2 hover:text-primary"
          >
            <X size={16} strokeWidth={1.75} aria-hidden />
          </button>
        </>
      }
      footer={
        <div className="flex w-full items-center gap-3">
          {/* 批量提交失败的摘要常驻 footer（F4 修复环，2026-12-09 评审）：与编辑弹窗同款——
              不随内容滚动、与按钮同行可见。只在批量模式显示（错误状态只在批量路径产生；
              切回单任务时旧摘要不露出，与原「只在批量分支渲染」的行为一致） */}
          {mode === 'batch' && batchError !== null && (
            <p role="alert" className="min-w-0 flex-1 break-words text-xs leading-relaxed text-status-error">
              {batchError}
            </p>
          )}
          {/* 本机单任务提交失败（F4 修复环第 2 轮）：同款错误位——常驻 footer、可换行、
              不挤按钮组。这条路径没有 toast 兜底，此前失败毫无反馈 */}
          {mode === 'single' && singleLocalError !== null && (
            <p role="alert" className="min-w-0 flex-1 break-words text-xs leading-relaxed text-status-error">
              {singleLocalError}
            </p>
          )}
          <div className="ml-auto flex shrink-0 items-center gap-2">
            <Button type="button" variant="ghost" onClick={onClose} disabled={submitting}>
              取消
            </Button>
            <Button type="submit" form={formId} disabled={!canSubmit || submitting}>
              {submitting ? '创建中...' : submitLabel}
            </Button>
          </div>
        </div>
      }
    >
      <form
        id={formId}
        onSubmit={handleSubmit}
        className={
          // 双栏栅格（spec §4.1——两栏等分；h-full 吃满定高壳，两栏才有确定的高度可分）：单任务与有路由
          // 入口的批量共用；无路由入口的批量回落单列（R5）——flex-1 吃满定高壳，批量任务书才撑得起整高
          batchFallback
            ? 'flex flex-1 min-h-0 flex-col gap-1'
            : 'grid h-full grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-5'
        }
      >
        {mode === 'batch' ? (
          batchFallback ? (
            // 无路由入口回落（R5）：单列，label 与 textarea 是表单的直属子项（全宽整高）
            batchSheet
          ) : (
            <>
              {/* 左栏：执行位置 → 批量并发超限提示行（与执行位置强相关，随其之下）→ peer 草稿优先级 /
                  外派执行方式区（条件同现状）。栏内滚动，滚动条槽（D2）随滚动容器落在这里 */}
              <div
                data-testid="create-task-left-col"
                className="flex min-h-0 flex-col gap-3 overflow-y-auto pr-1 [scrollbar-gutter:stable]"
              >
                {routingAvailable && (
                  <RunRoutingField
                    precheck={precheck}
                    value={routing}
                    onChange={setRouting}
                    taskCount={batchCount > 0 ? batchCount : undefined}
                    permissionTier={permissionTier}
                    onPermissionTierChange={setPermissionTier}
                  />
                )}
                {mode === 'batch' && routingAvailable && remoteRouting && batchCount > maxConcurrent && (
                  <p
                    data-testid="batch-concurrency-hint"
                    className="break-words text-xs leading-relaxed text-status-warning"
                  >
                    批量 {batchCount} 行已超过目标并发上限（{maxConcurrent}）：超出部分可能被目标节点拒派
                    （declined，任务保留待处理可重试派发）。提交不会被拦截。
                  </p>
                )}
                {routingAvailable && remoteRouting && peerDraft && (
                  <Select
                    label="优先级（整批草稿统一）"
                    value={priority}
                    onChange={(e) => setPriority(e.target.value as Priority)}
                  >
                    <option value="low">低</option>
                    <option value="medium">中</option>
                    <option value="high">高</option>
                  </Select>
                )}
                {/* M5.3：外派执行方式区（批量分支——整批统一团队，2026-10-31 裁定）；
                    peer 草稿退场（无执行编排——接收方自行安排） */}
                {routingAvailable && remoteRouting && !peerDraft && executionModeSection}
              </div>
              {/* 右栏：批量任务书整高（spec §4.3）——textarea 是 flex 列容器的直属子项，flex-1 吃满
                  label 之下到栏底的整高；行数多时在框内滚动 */}
              <div data-testid="create-task-desc-col" className="flex min-h-0 flex-col gap-1">
                {batchSheet}
              </div>
            </>
          )
        ) : (
          <>
            {/* 左栏：全部表单字段（spec §4.2 / §4.4 字段序），栏内滚动。滚动条槽（D2）落在这里：
                壳 overflow-hidden 不带槽，栏内字段滚动时不横移 */}
            <div
              data-testid="create-task-left-col"
              className="flex min-h-0 flex-col gap-3 overflow-y-auto pr-1 [scrollbar-gutter:stable]"
            >
              <Input
                label="标题*"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                autoFocus
              />
              {routingAvailable && (
                <RunRoutingField
                  precheck={precheck}
                  value={routing}
                  onChange={setRouting}
                  permissionTier={permissionTier}
                  onPermissionTierChange={setPermissionTier}
                />
              )}
              {routingAvailable && remoteRouting && peerDraft && (
                <Select
                  label="优先级"
                  value={priority}
                  onChange={(e) => setPriority(e.target.value as Priority)}
                >
                  <option value="low">低</option>
                  <option value="medium">中</option>
                  <option value="high">高</option>
                </Select>
              )}
              {/* M5.3：外派执行方式区（单任务分支）；peer 草稿退场 */}
              {routingAvailable && remoteRouting && !peerDraft && executionModeSection}
              {!remoteRouting && (
                <>
                  <Select
                    label="委派目标类型"
                    value={targetKind}
                    onChange={handleTargetKindChange}
                  >
                    <option value="none">不指派（存为草稿）</option>
                    <option value="agent">agent</option>
                    <option value="team">团队</option>
                    <option value="session">会话</option>
                  </Select>
                  {targetKind === 'agent' && (
                    <Select
                      label="委派目标"
                      value={assigneeAgentId ?? ''}
                      onChange={handleAssigneeChange}
                    >
                      <option value="">未指派</option>
                      {assignments.map((a) => (
                        <option key={a.instanceId} value={a.instanceId}>
                          {a.agentName}
                        </option>
                      ))}
                    </Select>
                  )}
                  {targetKind === 'team' && (
                    <Select label="委派目标" value={targetTeamId} onChange={(e) => setTargetTeamId(e.target.value)}>
                      <option value="">请选择团队</option>
                      {teams.map((t) => (
                        <option key={t.id} value={t.id}>
                          {t.name}
                        </option>
                      ))}
                    </Select>
                  )}
                  {targetKind === 'session' && (
                    <Select
                      label="委派目标"
                      value={targetSessionId}
                      onChange={(e) => setTargetSessionId(e.target.value)}
                    >
                      <option value="">请选择会话</option>
                      {sessions.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.title}
                        </option>
                      ))}
                    </Select>
                  )}
                  <Select
                    label="分组"
                    value={groupId}
                    onChange={(e) => setGroupId(e.target.value)}
                  >
                    <option value="">不分组</option>
                    {groups.map((g) => (
                      <option key={g.id} value={g.id}>
                        {g.name}
                      </option>
                    ))}
                  </Select>
                  <Select
                    label="优先级"
                    value={priority}
                    onChange={(e) => setPriority(e.target.value as Priority)}
                  >
                    <option value="low">低</option>
                    <option value="medium">中</option>
                    <option value="high">高</option>
                  </Select>
                  {/* 循环规则（Task 12）：六段式 RecurrenceField 取代旧下拉 + 零散输入；
                      位置紧接优先级之后（定值 V04）。value 传 recurrence.rule（裁定 2）——
                      打开时刚清零等价 null，切模式回来把上一次的规则传回去恢复选择；
                      onChange 经 setRecurrenceLinked 顺带做验收联动（V47） */}
                  <RecurrenceField value={recurrence.rule} onChange={setRecurrenceLinked} />
                  <div className="flex flex-col gap-1">
                    <Input
                      label="计划开始"
                      type="datetime-local"
                      value={scheduledAt}
                      onChange={(e) => setScheduledAt(e.target.value)}
                    />
                    {/* 说明行（定值 V44 / V45）：当前规则是时间点规则（cron: 前缀）时才显示——
                        不重复 / 间隔 / 报错（rule 为 null）时不显示 */}
                    {recurrence.rule !== null && recurrence.rule.startsWith('cron:') && (
                      <p className="text-xs leading-4 text-tertiary">
                        留空：带时间点规则的任务，启动后等到下一个时间点再跑
                      </p>
                    )}
                  </div>
                  <div className="flex flex-col gap-1.5">
                    <span className="text-xs text-secondary">验收方式</span>
                    <label className="flex items-start gap-2 rounded-md border border-subtle px-2.5 py-2 text-xs">
                      <input
                        type="radio"
                        name="acceptance-policy"
                        className="mt-0.5"
                        checked={acceptancePolicy === 'auto'}
                        onChange={() => { setAcceptancePolicy('auto'); setPolicyTouched(true); }}
                      />
                      <span>
                        <span className="text-primary">自动验收（循环 / 巡检任务推荐）</span>
                        <span className="block text-tertiary">执行完成即结束，不打扰；失败时才提醒，结果留在会话时间线。</span>
                      </span>
                    </label>
                    <label className="flex items-start gap-2 rounded-md border border-subtle px-2.5 py-2 text-xs">
                      <input
                        type="radio"
                        name="acceptance-policy"
                        className="mt-0.5"
                        checked={acceptancePolicy === 'manual'}
                        onChange={() => { setAcceptancePolicy('manual'); setPolicyTouched(true); }}
                      />
                      <span>
                        <span className="text-primary">人工验收（交付型任务）</span>
                        <span className="block text-tertiary">执行方提交后进入「待验收」，由你在看板或会话裁决。</span>
                      </span>
                    </label>
                  </div>
                </>
              )}
            </div>
            {/* 右栏：描述整高（spec §4.1–§4.2）——textarea 是 flex 列容器的直属子项，
                flex-1 吃满 label 与底部提示行之间的整高；长任务书在框内滚动 */}
            <div data-testid="create-task-desc-col" className="flex min-h-0 flex-col gap-1">
              <label htmlFor="create-task-desc" className="text-sm text-secondary">
                描述<span className="text-xs text-tertiary"> · 任务书全文，会原样发给执行 agent</span>
              </label>
              <textarea
                id="create-task-desc"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                className="w-full flex-1 min-h-0 resize-none rounded border border-subtle bg-surface-2 px-3 py-2 text-[13px] leading-relaxed text-primary focus:border-focus focus:outline-none"
              />
              <p className="mt-1 text-xs leading-4 text-tertiary">支持长任务书直接粘贴；右栏随弹窗高度自适应。</p>
            </div>
          </>
        )}
      </form>
    </Dialog>
  );
}
