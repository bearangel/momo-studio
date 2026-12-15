// renderer/src/components/task-board/EditTaskDialog.tsx
//
// 任务编辑对话框（K5：此前任务创建后无任何编辑入口——标题/描述/优先级/
// 委派目标/计划时间全部不可改）。字段布局与 CreateTaskDialog 同构；
// 打开时按现有 TaskRow 预填（循环规则交 RecurrenceField——value 取打开瞬间的
// 规则快照，组件自行归一回填，旧编码 daily@ / weekly@ 回传的就是 cron: 串），
// 提交走 task.store.update（后端 task:update 剥离 status，状态仍由
// transition 通道独占——编辑不会误触状态机）。
// 仅非终态任务渲染入口（终态任务的执行事实已定，编辑元数据无意义）。
// 任务看板 UI 优化（spec 2026-12-15 §4.5）：套新建任务弹窗同款 840px 双栏壳——左栏承载全部
// 表单字段（栏内滚动，滚动条槽 D2 落在这里）、右栏描述撑满整高；编辑弹窗没有批量模式与分组
// 字段。字段状态机零改动，只动布局容器（壳类名的取舍见 Dialog 处注释）。
//
// 插件总闸（spec 2026-12-05-plugin-master-switch-agents R6 / 定值清单 §5c-5d）：「委派目标」是
// 选择类界面——候选只列可用成员，所属插件在本工作空间停用的智能体不列。当前指派正是这样的
// 成员时，下拉以一个中性占位选项选中态占位（value = 当前指派的实例 id，受控 select 才选得中它、
// 表单值不会被悄悄改掉）：直接保存 = 指派保持不变（主进程只在值变化时才校验）。
import { useEffect, useId, useState, type FormEvent } from 'react';
import { useTaskStore } from '../../stores/task.store';
import { RunRoutingField } from '../workgroup/RunRoutingField';
import { ipc } from '../../ipc/client';
import { useWorkspaceStore } from '../../stores/workspace.store';
import type {
  PermissionTier,
  RoutingPrecheckResult,
  TaskRow,
  TaskRouting,
  WorkspaceAgentMember,
} from '../../ipc/types';
import { availableMembers, memberStatus } from '../../lib/member-status';
import { Dialog } from '../ui/Dialog';
import { Button } from '../ui/Button';
import { Input } from '../ui/Input';
import { Select } from '../ui/Select';
import { RecurrenceField } from './RecurrenceField';

interface EditTaskDialogProps {
  open: boolean;
  onClose: () => void;
  /** 编辑成功后回调（详情面板据此刷新单条） */
  onSaved: () => void;
  task: TaskRow;
  workspaceId: string;
}

type Priority = 'low' | 'medium' | 'high';
type TargetKind = 'none' | 'agent' | 'team' | 'session';

/** ms 时间戳 → datetime-local 输入值（秒级 ISO）；null → 空串 */
function toDatetimeLocal(ms: number | null): string {
  if (ms == null) return '';
  const d = new Date(ms);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function priorityToLabel(p: number): Priority {
  if (p >= 10) return 'high';
  if (p >= 5) return 'medium';
  return 'low';
}

export function EditTaskDialog({ open, onClose, onSaved, task, workspaceId }: EditTaskDialogProps) {
  const update = useTaskStore((s) => s.update);
  // 表单 id（F4，2026-12-09）：按钮行在 Dialog 的 footer 里（不随内容滚动），
  // footer 的提交按钮经 form 属性关联到下面的 <form>
  const formId = useId();
  const [title, setTitle] = useState(task.title);
  const [description, setDescription] = useState(task.description);
  const [priority, setPriority] = useState<Priority>(priorityToLabel(task.priority));
  const [targetKind, setTargetKind] = useState<TargetKind>(
    task.assigneeAgentId ? 'agent' : task.targetTeamId ? 'team' : task.targetSessionId ? 'session' : 'none',
  );
  const [assigneeAgentId, setAssigneeAgentId] = useState<string>(
    task.assigneeAgentId ?? '',
  );
  const [targetTeamId, setTargetTeamId] = useState(task.targetTeamId ?? '');
  const [targetSessionId, setTargetSessionId] = useState(task.targetSessionId ?? '');
  const [scheduledAt, setScheduledAt] = useState(toDatetimeLocal(task.scheduledAt));
  // 循环规则 cron 化（Task 12）：唯一循环状态，只由 RecurrenceField 的 onChange 写入。
  // value 传打开瞬间的 task.recurrenceRule 快照（组件只在挂载时读取）；不能在下方打开的
  // 重置 effect 里再写——组件与弹窗在同一次提交里挂载，子组件的挂载回调先于父组件的
  // effect 执行，先写入的归一规则 / 错误会被随后执行的重置覆盖（旧编码不再归一入库、
  // 库里带坏规则的任务保存不再被禁）
  const [recurrence, setRecurrence] = useState<{ rule: string | null; error: string | null }>({
    rule: null,
    error: null,
  });
  // D8 验收策略（2026-11-19）：编辑任务可切换验收方式；初值 = 任务现值
  const [acceptancePolicy, setAcceptancePolicy] = useState<'auto' | 'manual'>(
    task.autoAccept ? 'auto' : 'manual',
  );
  const [assignments, setAssignments] = useState<Array<{ instanceId: string; agentName: string }>>([]);
  /** 成员清单里不可用成员（所属插件在本工作空间停用）的实例 id——判断当前指派要不要显示占位 */
  const [unavailableAssigneeIds, setUnavailableAssigneeIds] = useState<ReadonlySet<string>>(new Set());
  const [teams, setTeams] = useState<Array<{ id: string; name: string }>>([]);
  const [sessions, setSessions] = useState<Array<{ id: string; title: string }>>([]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // 1.10.0 编辑对齐：执行位置（与新建任务同款 RunRoutingField）。仅「未派发态」
  // 可改道（无 delegation_id 或已失败）；已派发在账行隐藏（改道走失败重派语义）
  const [routing, setRouting] = useState<TaskRouting>(task.routing ?? { mode: 'local' });
  const [permissionTier, setPermissionTier] = useState<PermissionTier>('confirm');
  const [precheck, setPrecheck] = useState<RoutingPrecheckResult | null>(null);
  const canRoute = task.delegationId == null || task.status === 'failed';
  const peerNodeSelected =
    routing.mode === 'node' &&
    precheck?.groups.find((g) => g.groupId === routing.groupId)?.mode === 'peer';

  // 预填是「打开瞬间的快照」——依赖收窄到 open：父组件（TaskDetailPanel）
  // 5s 轮询会用新对象引用刷新 task prop，若 task 留在依赖里，用户填写中的
  // 表单会被外部快照静默重置（K8：委派目标选型被打回「不指派」）。
  // task/workspaceId 读闭包捕获的打开瞬间值；重新打开（open false→true）自然重取最新
  useEffect(() => {
    if (!open) return;
    setTitle(task.title);
    setDescription(task.description);
    setPriority(priorityToLabel(task.priority));
    setTargetKind(
      task.assigneeAgentId ? 'agent' : task.targetTeamId ? 'team' : task.targetSessionId ? 'session' : 'none',
    );
    setAssigneeAgentId(task.assigneeAgentId ?? '');
    setTargetTeamId(task.targetTeamId ?? '');
    setTargetSessionId(task.targetSessionId ?? '');
    setScheduledAt(toDatetimeLocal(task.scheduledAt));
    // D8 验收策略随打开瞬间的任务重置（复审后存量修复）：初值 useState 只在首次挂载求值，
    // 而两个父组件（详情面板 / 看板卡片）常驻挂载、只翻转 open——不重置会把上一个任务的
    // 验收方式带进下一个，补丁恒带 autoAccept，直接保存就写错数据
    setAcceptancePolicy(task.autoAccept ? 'auto' : 'manual');
    setRouting(task.routing ?? { mode: 'local' });
    setPermissionTier('confirm');
    setError(null);
    // 预检失败（hub 离线等）→ null：RunRoutingField 呈仅本机态，编辑退化为旧行为
    const wsName = useWorkspaceStore
      .getState()
      .workspaces.find((w) => w.id === workspaceId)?.name ?? '';
    if (wsName !== '') {
      ipc.hub
        .routingPrecheck({ workspaceName: wsName })
        .then((r) => setPrecheck(r))
        .catch(() => setPrecheck(null));
    }
    ipc.agent.listMembers(workspaceId).then((list: WorkspaceAgentMember[]) => {
      // 候选只列可用成员；不可用的另记 id（当前指派落在其中时下拉显示中性占位选项）
      setAssignments(
        availableMembers(list).map((a) => ({ instanceId: a.instanceId, agentName: a.agentName })),
      );
      setUnavailableAssigneeIds(
        new Set(list.filter((m) => memberStatus(m) === 'unavailable').map((m) => m.instanceId)),
      );
    });
    ipc.team.list(workspaceId).then((list) => setTeams(list.map((t) => ({ id: t.id, name: t.name }))));
    ipc.session.list(workspaceId).then((list) => setSessions(list.map((s) => ({ id: s.id, title: s.title }))));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // 关闭清零：recurrence 只由组件 onChange 写入（打开的重置 effect 不碰它）；弹窗关闭即
  // 卸载（!open 时 return null），重新打开组件重挂载、按新快照重新回调——这里清掉的是
  // 关闭瞬间的残值，不跨开合泄漏
  useEffect(() => {
    if (open) return;
    setRecurrence({ rule: null, error: null });
  }, [open]);

  if (!open) return null;

  // 当前指派是清单里的不可用成员（所属插件在本工作空间已停用）。已不存在的成员（被移出等，
  // 不在清单里）不算——占位文案说的是「插件已停用」，对不上
  const assigneeUnavailable = assigneeAgentId !== '' && unavailableAssigneeIds.has(assigneeAgentId);

  // peer 草稿无执行编排目标——委派目标校验豁免（目标区已退场）
  const targetMissing =
    !peerNodeSelected &&
    ((targetKind === 'agent' && !assigneeAgentId) ||
      (targetKind === 'team' && !targetTeamId) ||
      (targetKind === 'session' && !targetSessionId));

  const handleSubmit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    // 循环规则报错时保存禁用（按钮 + submit 双保险）：此刻 recurrence.rule 为 null，
    // 放行等于把任务既有的规则清空——正是本弹窗修掉的那条丢规则路径
    if (!title.trim() || submitting || targetMissing || recurrence.error !== null) return;
    setSubmitting(true);
    setError(null);
    try {
      const priorityNum = priority === 'high' ? 10 : priority === 'medium' ? 5 : 1;
      await update(task.id, {
        title: title.trim(),
        description,
        priority: priorityNum,
        ...(canRoute ? { routing } : {}),
        // peer 草稿不带执行编排（hub 白名单互斥）——三目标置空
        assigneeAgentId: peerNodeSelected ? null : targetKind === 'agent' ? assigneeAgentId : null,
        targetTeamId: peerNodeSelected ? null : targetKind === 'team' ? targetTeamId : null,
        targetSessionId: peerNodeSelected ? null : targetKind === 'session' ? targetSessionId : null,
        // 组件归一后的规则串原样入库（旧编码 daily@ / weekly@ 打开即回传 cron: 串——
        // 原样保存即归一）；不重复为 null
        recurrenceRule: recurrence.rule,
        scheduledAt: scheduledAt ? new Date(scheduledAt).getTime() : null,
        // D8：验收策略可编辑（影响下次及续期实例）
        autoAccept: acceptancePolicy === 'auto',
      });
      // 外派路由：保存后立即派发（与新建任务的提交即派发同节奏；失败行留
      // 待派发卡重试——重派入口语义不变）
      if (canRoute && routing.mode !== 'local') {
        await ipc.hub.retryDispatch({ taskId: task.id });
      }
      onSaved();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  // 内容区壳（任务看板 UI 优化 spec 2026-12-15 §4.1 / §4.5）：与新建任务弹窗同款双栏壳（两个弹窗的
  // 字段集不同，壳只是一组类名——各自内联，不抽共享组件）。经 bodyClassName 覆盖 Dialog 默认的
  // flex-1 / overflow-auto：定高 600px、自己不滚（overflow-hidden），滚动下沉到左栏。
  // 覆盖成 flex-initial（0 1 auto）：Dialog 默认的 flex-1 留不得，换成 flex-none 也不行
  //（真 Chromium 实测，与新建任务弹窗同一组结论）：
  //   - 留 flex-1（basis 0%）：弹窗高度不定，栅格的 h-full 无处解析 → 栅格涨到内容高、左栏不滚；
  //   - 换 flex-none（不收缩）：视口高 < 750px（弹窗总高 717.5 + 上下 16px×2）时壳仍占 600px，footer 被
  //     顶出弹窗盒，再矮就出视口（1280×720 即出 12.5px）——F4「按钮常驻可见」回归（按钮行就在 footer 里）。
  // flex-initial 基准 600：放得下时定高，放不下时收缩——footer 始终在视口内，收缩量由左栏滚动
  // 与描述框变矮吸收。
  // 滚动条槽（F4 / D2）不在这里带：壳带槽会在右侧多出 8px 空槽，槽随滚动容器落左栏
  //（Dialog 原子件不全局加）
  return (
    <Dialog
      open
      onClose={onClose}
      title={`编辑任务 #${task.id}`}
      width={840}
      bodyClassName="flex-initial h-[600px] overflow-hidden min-h-0 flex flex-col"
      footer={
        <div className="flex w-full items-center gap-3">
          {/* 保存失败的提示常驻 footer（F4 修复环，2026-12-09 评审）：不随内容滚动、
              与按钮同行可见。无错误时不渲染，按钮组 ml-auto 仍靠右（外观与改前一致） */}
          {error !== null && (
            <p role="alert" className="min-w-0 flex-1 break-words text-xs text-status-error">
              {error}
            </p>
          )}
          <div className="ml-auto flex shrink-0 items-center gap-2">
            <Button type="button" variant="ghost" onClick={onClose} disabled={submitting}>
              取消
            </Button>
            <Button
              type="submit"
              form={formId}
              disabled={!title.trim() || submitting || targetMissing || recurrence.error !== null}
            >
              {submitting ? '保存中...' : '保存'}
            </Button>
          </div>
        </div>
      }
    >
      <form
        id={formId}
        onSubmit={handleSubmit}
        className="grid h-full grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-5"
      >
        {/* 左栏：表单字段（spec §4.5 字段序；编辑弹窗没有分组字段），栏内滚动。滚动条槽（D2）落在
            这里：壳 overflow-hidden 不带槽，栏内字段滚动时不横移 */}
        <div
          data-testid="edit-task-left-col"
          className="flex min-h-0 flex-col gap-3 overflow-y-auto pr-1 [scrollbar-gutter:stable]"
        >
          <Input label="标题*" value={title} onChange={(e) => setTitle(e.target.value)} autoFocus />
          {canRoute && precheck !== null && (
            <RunRoutingField
              precheck={precheck}
              value={routing}
              onChange={setRouting}
              permissionTier={permissionTier}
              onPermissionTierChange={setPermissionTier}
            />
          )}
          {!peerNodeSelected && (
            <>
              <Select
                label="委派目标类型"
                value={targetKind}
                onChange={(e) => setTargetKind(e.target.value as TargetKind)}
              >
                <option value="none">不指派</option>
                <option value="agent">agent</option>
                <option value="team">团队</option>
                <option value="session">会话</option>
              </Select>
              {targetKind === 'agent' && (
                <Select
                  label="委派目标"
                  value={assigneeAgentId}
                  onChange={(e) => setAssigneeAgentId(e.target.value)}
                >
                  {/* 当前指派的智能体所属插件已停用：它不进候选（选择类界面不列），以中性占位选项
                      选中态占位——value 就是当前指派的实例 id，直接保存 = 指派保持不变 */}
                  {assigneeUnavailable && (
                    <option value={assigneeAgentId} disabled>
                      请选择 agent（当前指派的智能体所属插件已停用）
                    </option>
                  )}
                  <option value="">请选择 agent</option>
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
            </>
          )}
          <Select label="优先级" value={priority} onChange={(e) => setPriority(e.target.value as Priority)}>
            <option value="low">低</option>
            <option value="medium">中</option>
            <option value="high">高</option>
          </Select>
          {/* 循环规则（Task 12）：六段式 RecurrenceField 取代旧下拉 + 零散输入；位置紧接
              优先级之后（定值 V04）。value 是打开瞬间的规则快照，只被组件挂载时读一次 */}
          <RecurrenceField value={task.recurrenceRule ?? null} onChange={setRecurrence} />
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
          {/* D8 验收策略（2026-11-19）：任务级属性——巡检/循环选自动（零打扰），交付型选人工 */}
          <div className="flex flex-col gap-1.5">
            <span className="text-xs text-secondary">验收方式</span>
            <label className="flex items-start gap-2 rounded-md border border-subtle px-2.5 py-2 text-xs">
              <input
                type="radio"
                name="edit-acceptance-policy"
                className="mt-0.5"
                checked={acceptancePolicy === 'auto'}
                onChange={() => setAcceptancePolicy('auto')}
              />
              <span>
                <span className="text-primary">自动验收</span>
                <span className="block text-tertiary">执行完成即结束，失败才提醒（循环 / 巡检推荐）。</span>
              </span>
            </label>
            <label className="flex items-start gap-2 rounded-md border border-subtle px-2.5 py-2 text-xs">
              <input
                type="radio"
                name="edit-acceptance-policy"
                className="mt-0.5"
                checked={acceptancePolicy === 'manual'}
                onChange={() => setAcceptancePolicy('manual')}
              />
              <span>
                <span className="text-primary">人工验收</span>
                <span className="block text-tertiary">提交后待裁决（交付型任务）。</span>
              </span>
            </label>
          </div>
        </div>
        {/* 右栏：描述整高（spec §4.5）——textarea 是 flex 列容器的直属子项，flex-1 吃满 label 与底部
            提示行之间的整高；长任务书在框内滚动。label 与新建任务弹窗同款（评审 R3 同壳原则）；
            label→框间距 4px 同新建右栏：只由容器的 gap-1 给，textarea 不带旧的 mt-1（带上会叠加成 8px）。
            预填值是打开瞬间的 task.description 快照（K8，由打开的重置 effect 写入） */}
        <div data-testid="edit-task-desc-col" className="flex min-h-0 flex-col gap-1">
          <label htmlFor="edit-task-desc" className="text-sm text-secondary">
            描述<span className="text-xs text-tertiary"> · 任务书全文，会原样发给执行 agent</span>
          </label>
          <textarea
            id="edit-task-desc"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            className="w-full flex-1 min-h-0 resize-none rounded border border-subtle bg-surface-2 px-3 py-2 text-[13px] leading-relaxed text-primary focus:border-focus focus:outline-none"
          />
          <p className="mt-1 text-xs leading-4 text-tertiary">支持长任务书直接粘贴；右栏随弹窗高度自适应。</p>
        </div>
      </form>
    </Dialog>
  );
}
