// renderer/src/components/im/HumanRequestPanel.tsx
//
// 会话请求面板（任务生命周期 v2 Task 22）：固定于 composer 上方，会话内有
// 未决人工请求时出现——四种 kind 卡（tool_gate 工具门 / question 提问 /
// manual_action 人工操作 / acceptance 验收）× 三态（未决 / 超时预警 / 多卡堆叠）。
// 绑定视觉合同：.omo/previews/2026-11-13-task-lifecycle-session.html 第 1 节
// （页尾定值清单 #1–#10 逐项落地；状态色唯一来源 Badge tone / 语义 token）。
//
// 数据面（human.store，Task 22）：挂载即 initSubscriptions + loadPending；
// human:changed / task:runChanged 推送驱动的重拉在 store 内合并。答复：
//   - tool_gate / question / manual_action → store.answer（ipc.human.answer）
//   - acceptance → ipc.task.accept / ipc.task.reject（主进程 answerHuman 对
//     acceptance 人话拒——验收不走 human.answer，Task 16 契约）
// 挂载点（MiddlePanel）：任务执行会话与普通会话都挂；只读会话（委派跟踪，
// session.readOnly T17）也挂——跟踪会话要能操作远端请求。
//
// P2 S6 镜像行（originNodeId 非空——远端节点落的行）：远端来源徽标 + 代答
// 提示行（CONTRACT 2026-11-14-tracking #1–#3）；peer 镜像行（peerMirror）
// → 中性卡无操作钮（#4/#5——发起方无代答入口，主进程 human:answer 兜底拒）。
// 绑定视觉合同：.omo/previews/2026-11-14-task-lifecycle-p2-tracking.html。
import { useEffect, useMemo, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronRight,
  CircleCheck,
  CircleHelp,
  ClipboardCheck,
  Clock,
  CornerDownRight,
  Hand,
  Hourglass,
  ListTodo,
  Maximize2,
  Minimize2,
  Network,
  ShieldCheck,
  type LucideIcon,
} from 'lucide-react';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { MarkdownBody } from './MarkdownBody';
import type {
  HumanAnswerInput,
  HumanRequestKind,
  HumanRequestRow,
  HumanTimeoutPolicy,
  PermissionResourceKind,
  PermissionScope,
  ToolGatePermissionTarget,
  ToolGatePermissionView,
} from '../../ipc/types';
import { ipc } from '../../ipc/client';
import { useHumanStore } from '../../stores/human.store';
import { useTaskStore } from '../../stores/task.store';
import { Badge, type BadgeTone } from '../ui/Badge';
import { Button } from '../ui/Button';
import { cn } from '../../lib/cn';
import {
  permissionKindLabel,
  permissionUnavailableNote,
} from '../../lib/permission-display';

/** 超时预警线：剩余 < 5 分钟进入 warning 态（描边 + 剩余时间 pill） */
const WARN_REMAINING_MS = 5 * 60_000;
/** 剩余时间 / 等待时长刷新间隔（分钟级展示，30s 足够细） */
const TICK_MS = 30_000;

// ── kind 元数据（定值清单 #4：语义色仅图标着色，标题恒 text-primary）──────────

interface KindMeta {
  title: string;
  /** 卡头右侧与折叠行的短标签 */
  label: string;
  icon: LucideIcon;
  iconClass: string;
  badgeTone: BadgeTone;
}

const KIND_META: Record<HumanRequestKind, KindMeta> = {
  tool_gate: {
    title: '需要你的授权',
    label: '工具门',
    icon: ShieldCheck,
    iconClass: 'text-status-warning',
    badgeTone: 'warning',
  },
  question: {
    title: '需要你确认',
    label: '提问',
    icon: CircleHelp,
    iconClass: 'text-accent-500',
    badgeTone: 'accent',
  },
  manual_action: {
    title: '需要人工操作',
    label: '人工操作',
    icon: Hand,
    iconClass: 'text-status-violet',
    badgeTone: 'violet',
  },
  acceptance: {
    title: '提交验收',
    label: '验收',
    icon: ClipboardCheck,
    iconClass: 'text-status-success',
    badgeTone: 'success',
  },
};

/** 超时策略提示（超时预警态替换描述行，预览 1B） */
const TIMEOUT_POLICY_HINT: Record<HumanTimeoutPolicy, string> = {
  deny_and_wrap: '超时策略：工具门到期默认「拒绝并让 agent 收尾」，不算 failed。',
  keep_waiting: '超时策略：到期保持等待中，不会自动失败。',
  escalate: '超时策略：人工操作到期默认「转交发起人」，任务保持等待中。',
  fail: '超时策略：到期任务将标记失败。',
  cancel: '超时策略：到期请求将取消。',
};

// ── payload / options 解析（畸形 → null，卡片降级渲染）──────────────────────

interface ToolGatePayload {
  toolName: string;
  command: string;
  dirs: string[];
}

function parseJson(raw: string | null): unknown {
  if (raw === null) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function parseToolGate(row: HumanRequestRow): ToolGatePayload | null {
  const parsed = parseJson(row.payloadJson);
  if (typeof parsed !== 'object' || parsed === null) return null;
  const gate = (parsed as { toolGate?: unknown }).toolGate;
  if (typeof gate !== 'object' || gate === null) return null;
  const g = gate as { toolName?: unknown; command?: unknown; dirs?: unknown };
  if (typeof g.command !== 'string' || !Array.isArray(g.dirs)) return null;
  if (g.dirs.some((d) => typeof d !== 'string')) return null;
  return {
    toolName: typeof g.toolName === 'string' ? g.toolName : 'bash',
    command: g.command,
    dirs: g.dirs,
  };
}

/**
 * 解析 tool_gate 行 payloadJson.permission 段（2026-12-27 沙箱权限模型 P1）：
 * 合法（requestId + resource + scopes 形状正确）才返回视图；缺失 / 畸形一律返回 null，
 * 调用方回落 legacy toolGate / db 解析（设计 §12.2：新字段畸形按旧字段兜底不崩）。
 */
const PERMISSION_RESOURCE_KINDS: readonly PermissionResourceKind[] = [
  'file_read',
  'file_write',
  'external_directory',
  'command',
  'network',
  'open_external',
];
const PERMISSION_SCOPES: readonly PermissionScope[] = ['once', 'session', 'workspace', 'forever'];

function isPermissionScope(v: unknown): v is PermissionScope {
  return typeof v === 'string' && (PERMISSION_SCOPES as readonly string[]).includes(v);
}

function parsePermission(row: HumanRequestRow): ToolGatePermissionView | null {
  const parsed = parseJson(row.payloadJson);
  if (typeof parsed !== 'object' || parsed === null) return null;
  const permission = (parsed as { permission?: unknown }).permission;
  if (typeof permission !== 'object' || permission === null) return null;
  const p = permission as {
    requestId?: unknown;
    resource?: unknown;
    scopes?: unknown;
    expiresAt?: unknown;
  };
  if (typeof p.requestId !== 'string' || p.requestId === '') return null;
  if (!Array.isArray(p.scopes) || !p.scopes.every(isPermissionScope)) return null;
  if (typeof p.expiresAt !== 'number') return null;
  const rawResource = p.resource;
  if (typeof rawResource !== 'object' || rawResource === null) return null;
  const r = rawResource as {
    kind?: unknown;
    targets?: unknown;
    command?: unknown;
    diff?: unknown;
    host?: unknown;
  };
  const kind = PERMISSION_RESOURCE_KINDS.find((k) => k === r.kind);
  if (!kind || !Array.isArray(r.targets)) return null;
  const targets: ToolGatePermissionTarget[] = [];
  for (const item of r.targets) {
    if (typeof item !== 'object' || item === null) return null;
    const t = item as { display?: unknown; canonical?: unknown; match?: unknown };
    if (
      typeof t.display !== 'string' ||
      typeof t.canonical !== 'string' ||
      (t.match !== 'exact' && t.match !== 'subtree')
    ) {
      return null;
    }
    targets.push({ display: t.display, canonical: t.canonical, match: t.match });
  }
  if (r.command !== undefined && typeof r.command !== 'string') return null;
  if (r.host !== undefined && typeof r.host !== 'string') return null;
  let diff: { text: string; truncated: boolean } | undefined;
  if (r.diff !== undefined) {
    if (typeof r.diff !== 'object' || r.diff === null) return null;
    const d = r.diff as { text?: unknown; truncated?: unknown };
    if (typeof d.text !== 'string' || typeof d.truncated !== 'boolean') return null;
    diff = { text: d.text, truncated: d.truncated };
  }
  return {
    requestId: p.requestId,
    resource: {
      kind,
      targets,
      ...(typeof r.command === 'string' ? { command: r.command } : {}),
      ...(diff !== undefined ? { diff } : {}),
      ...(typeof r.host === 'string' ? { host: r.host } : {}),
    },
    scopes: p.scopes,
    expiresAt: p.expiresAt,
  };
}

/** db-pro 载荷（spec 2026-11-17 §7-2）：{db:{connection,sql,opClass}} */
function parseDbGate(row: HumanRequestRow): { connection: string; sql: string; opClass: string } | null {
  const parsed = parseJson(row.payloadJson);
  if (typeof parsed !== 'object' || parsed === null) return null;
  const d = (parsed as { db?: unknown }).db;
  if (typeof d !== 'object' || d === null) return null;
  const g = d as { connection?: unknown; sql?: unknown; opClass?: unknown };
  if (typeof g.connection !== 'string' || typeof g.sql !== 'string' || typeof g.opClass !== 'string') {
    return null;
  }
  return { connection: g.connection, sql: g.sql, opClass: g.opClass };
}

interface QuestionOption {
  id: string;
  label: string;
  description?: string;
}

function parseOptions(row: HumanRequestRow): QuestionOption[] | null {
  const parsed = parseJson(row.optionsJson);
  if (!Array.isArray(parsed)) return null;
  const out: QuestionOption[] = [];
  for (const item of parsed) {
    if (typeof item !== 'object' || item === null) continue;
    const o = item as { id?: unknown; label?: unknown; description?: unknown };
    if (typeof o.id !== 'string' || typeof o.label !== 'string') continue;
    out.push({
      id: o.id,
      label: o.label,
      description: typeof o.description === 'string' ? o.description : undefined,
    });
  }
  // 空数组视为无选项（自由文本作答）
  return out.length > 0 ? out : null;
}

/**
 * 多选标记（2026-11-30 问题卡单选/多选）：payloadJson.question.multiSelect === true。
 * 存量卡没有这个键 = 单选；畸形载荷一律按单选（永不抛）。
 */
function isMultiSelectQuestion(row: HumanRequestRow): boolean {
  const parsed = parseJson(row.payloadJson);
  if (typeof parsed !== 'object' || parsed === null) return false;
  const question = (parsed as { question?: unknown }).question;
  if (typeof question !== 'object' || question === null) return false;
  return (question as { multiSelect?: unknown }).multiSelect === true;
}

function parseSteps(row: HumanRequestRow): Array<{ id: string; label: string }> | null {
  const parsed = parseJson(row.payloadJson);
  if (typeof parsed !== 'object' || parsed === null) return null;
  const ma = (parsed as { manualAction?: unknown }).manualAction;
  if (typeof ma !== 'object' || ma === null || !Array.isArray((ma as { steps?: unknown }).steps)) {
    return null;
  }
  const out: Array<{ id: string; label: string }> = [];
  for (const item of (ma as { steps: unknown[] }).steps) {
    if (typeof item !== 'object' || item === null) continue;
    const s = item as { id?: unknown; label?: unknown };
    if (typeof s.id !== 'string' || typeof s.label !== 'string') continue;
    out.push({ id: s.id, label: s.label });
  }
  return out.length > 0 ? out : null;
}

interface AcceptancePayload {
  runNo: number;
  summary: string;
  files: string[];
  artifacts: Array<{ label: string; value: string }>;
}

// ── 队长代问关联面（P2 裁决协议 spec 2026-11-22-dispatch-scheduling §5.3）────

/** payloadJson.contextNote：队长代问加注（与 manualAction.steps 等键并列） */
function parseContextNote(row: HumanRequestRow): string | null {
  const parsed = parseJson(row.payloadJson);
  if (typeof parsed !== 'object' || parsed === null) return null;
  const note = (parsed as { contextNote?: unknown }).contextNote;
  return typeof note === 'string' && note !== '' ? note : null;
}

/**
 * 代问关联块：question / manual_action 卡在 prompt 上方渲染——
 *   - row.taskId 在场 → 任务 chip（task store 查标题，未知降级裸 ID——
 *     点击跳任务/泳道入口后补，本块至少提供可见关联）
 *   - payloadJson.contextNote 在场 → 队长加注引用块
 */
function RelatedTaskBlock({ row }: { row: HumanRequestRow }) {
  const taskTitle = useTaskStore(
    (st) => st.tasks.find((t) => t.id === row.taskId)?.title ?? null,
  );
  const contextNote = parseContextNote(row);
  if (row.taskId === null && contextNote === null) return null;
  return (
    <div className="flex flex-col gap-1.5" data-testid={`human-related-${row.id}`}>
      {row.taskId !== null && (
        <span
          data-testid={`human-related-chip-${row.id}`}
          className="inline-flex w-fit items-center gap-1.5 rounded-full bg-surface-3 px-[7px] py-[2px] text-[10.5px] text-secondary"
        >
          <ListTodo size={11} strokeWidth={1.75} aria-hidden className="shrink-0 text-accent-500" />
          关联任务 · {taskTitle ?? row.taskId}
        </span>
      )}
      {contextNote !== null && (
        <blockquote
          data-testid={`human-related-note-${row.id}`}
          className="rounded-r-[5px] border-l-2 border-strong bg-surface-2 px-[9px] py-[6px] text-[11px] leading-[1.6] text-secondary"
        >
          {contextNote}
        </blockquote>
      )}
    </div>
  );
}

function parseAcceptance(row: HumanRequestRow): AcceptancePayload | null {
  const parsed = parseJson(row.payloadJson);
  if (typeof parsed !== 'object' || parsed === null) return null;
  const acc = (parsed as { acceptance?: unknown }).acceptance;
  if (typeof acc !== 'object' || acc === null) return null;
  const a = acc as { runNo?: unknown; summary?: unknown; files?: unknown; artifacts?: unknown };
  if (typeof a.runNo !== 'number' || typeof a.summary !== 'string') return null;
  const files = Array.isArray(a.files) && a.files.every((f) => typeof f === 'string')
    ? (a.files as string[])
    : [];
  const artifacts =
    Array.isArray(a.artifacts) &&
    a.artifacts.every(
      (x) =>
        typeof x === 'object' &&
        x !== null &&
        typeof (x as { label?: unknown }).label === 'string' &&
        typeof (x as { value?: unknown }).value === 'string',
    )
      ? (a.artifacts as Array<{ label: string; value: string }>)
      : [];
  return { runNo: a.runNo, summary: a.summary, files, artifacts };
}

// ── 时间展示工具 ────────────────────────────────────────────────────────────

function elapsedMinutes(row: HumanRequestRow, now: number): number {
  return Math.max(0, Math.floor((now - row.createdAt) / 60_000));
}

function remainingMinutes(row: HumanRequestRow, now: number): number | null {
  if (row.deadlineAt === null) return null;
  return Math.max(0, Math.ceil((row.deadlineAt - now) / 60_000));
}

/** 超时预警态判定：有 deadline 且剩余 < 5 分钟（含已过期——sweeper 未扫前的诚实展示） */
function isWarn(row: HumanRequestRow, now: number): boolean {
  return row.deadlineAt !== null && row.deadlineAt - now < WARN_REMAINING_MS;
}

// ── 通用小件（定值清单逐项）─────────────────────────────────────────────────

/** 命令块（#5）：mono 11px / surface-2 / 圆角 5px / 内距 7px 9px；inline 变体 2px 5px */
function CmdBlock({ command, inline = false }: { command: string; inline?: boolean }) {
  return (
    <code
      className={
        inline
          ? 'rounded-[5px] bg-surface-2 px-[5px] py-[2px] font-mono text-[11px] text-primary'
          : 'rounded-[5px] bg-surface-2 px-[9px] py-[7px] font-mono text-[11px] leading-[1.6] text-primary'
      }
    >
      {command}
    </code>
  );
}

/** 目录/文件 chip（#6）：10px / 2px 7px / 999px / surface-3 + text-secondary */
function Chips({ items }: { items: string[] }) {
  if (items.length === 0) return null;
  return (
    <div className="flex flex-wrap gap-[5px]">
      {items.map((it) => (
        <span
          key={it}
          className="rounded-full bg-surface-3 px-[7px] py-[2px] text-[10px] text-secondary"
        >
          {it}
        </span>
      ))}
    </div>
  );
}

/** 面板动作钮（#7）：btn-sm 24px / 圆角 6px / 字 11.5px；variant 组合由调用方定 */
const BTN_SM = 'h-6 px-[9px] text-[11.5px]';

/** 超时剩余 pill（#8）：18px 高 / 0 7px / 圆角 4px / warning-tint + warning 11px/500 */
function RemainPill({ minutes }: { minutes: number }) {
  return (
    <span className="inline-flex h-[18px] items-center gap-1 whitespace-nowrap rounded bg-status-warning-tint px-[7px] text-[11px] font-medium text-status-warning">
      <Clock size={11} strokeWidth={1.75} aria-hidden />
      剩余 {minutes} 分钟
    </span>
  );
}

// ── 镜像行（S6 远端来源判定 + 文案源）───────────────────────────────────────

/** 镜像行判定：origin_node_id 非空（S5 发起方镜像消费落的行；渲染层判空区分本地/镜像） */
function isRemoteRow(row: HumanRequestRow): boolean {
  return row.originNodeId !== null;
}

/** 远端节点名（presence 名缺失 → 「远端节点」降级） */
function remoteNodeLabel(row: HumanRequestRow): string {
  return row.originNodeName ?? '远端节点';
}

/**
 * 镜像行工作站段（S6 Important-1 清偿，S9）：S5 镜像落库时经组清单解析的
 * boundWorkspaceName 存于 payload_json `remote.workstation` 段——「来自 {节点} ·
 * {工作站}」徽标数据源。缺席/异形 → null（降级仅节点名，既有行为）。
 */
function remoteWorkstation(row: HumanRequestRow): string | null {
  const parsed = parseJson(row.payloadJson);
  if (typeof parsed !== 'object' || parsed === null) return null;
  const ws = (parsed as { remote?: { workstation?: unknown } }).remote?.workstation;
  return typeof ws === 'string' && ws !== '' ? ws : null;
}

/** 远端来源徽标（CONTRACT #1/#2）：accent tone + Network 11px；卡头标题后同位；
 *  工作站段在场时「来自 {节点名} · {工作站}」，缺席降级仅节点名 */
function RemoteOriginBadge({ row }: { row: HumanRequestRow }) {
  const workstation = remoteWorkstation(row);
  return (
    <Badge tone="accent">
      <Network size={11} strokeWidth={1.75} aria-hidden />
      来自 {remoteNodeLabel(row)}
      {workstation !== null ? ` · ${workstation}` : ''}
    </Badge>
  );
}

/** 代答提示行（CONTRACT #3，仅远端干预卡卡体首行）：CornerDownRight + 中性辅字 */
function RemoteAnswerHint({ row }: { row: HumanRequestRow }) {
  return (
    <div className="flex items-center gap-1 text-[10.5px] text-tertiary">
      <CornerDownRight size={11} strokeWidth={1.75} aria-hidden className="shrink-0" />
      代答后 {remoteNodeLabel(row)} 原地继续
    </div>
  );
}

/**
 * peer 平行组中性卡（CONTRACT #4/#5，同位替换面板槽位）：发起方对平行组镜像
 * 干预行无代答权（UI 无入口 + 主进程 human:answer 拒绝 + hub forbidden 三层
 * 防线）——灰调信息卡，无任何操作钮。
 */
function PeerNeutralCard({ row }: { row: HumanRequestRow }) {
  return (
    <div
      data-testid={`human-peer-neutral-${row.id}`}
      className="m-3 flex flex-col gap-1.5 rounded-lg border border-subtle bg-surface-1 px-3 py-2.5"
    >
      <div className="flex items-center gap-2">
        <Hourglass size={16} strokeWidth={1.75} aria-hidden className="shrink-0 text-tertiary" />
        <span className="text-xs font-medium text-secondary">执行方等待人工处理 · 无需你操作</span>
      </div>
      <div className="pl-[24px] text-[11px] leading-4 text-tertiary">
        平行组不转发人工请求，请在执行节点处理
      </div>
    </div>
  );
}

// ── 卡头（#2）───────────────────────────────────────────────────────────────

function CardHead({ row, now, extraAction }: {
  row: HumanRequestRow;
  now: number;
  extraAction?: React.ReactNode;
}) {
  const meta = KIND_META[row.kind];
  const warn = isWarn(row, now);
  const remain = remainingMinutes(row, now);
  const Icon = meta.icon;
  return (
    <div className="flex h-9 items-center gap-[7px] border-b border-subtle bg-surface-1 px-2.5">
      <Icon size={16} strokeWidth={1.75} aria-hidden className={meta.iconClass} />
      <span className="text-[12.5px] font-semibold text-primary">
        {meta.title}
        {row.kind === 'acceptance' && row.title !== '' ? ` · ${row.title}` : ''}
      </span>
      {isRemoteRow(row) && <RemoteOriginBadge row={row} />}
      <span className="ml-auto flex items-center gap-[5px] whitespace-nowrap text-[11px] text-tertiary">
        {warn && remain !== null && <RemainPill minutes={remain} />}
        {warn ? meta.label : `${meta.label} · 等待 ${elapsedMinutes(row, now)} 分钟`}
      </span>
      {extraAction}
    </div>
  );
}

// ── 四种 kind 卡体（#3：内距 10px 12px / 纵向 gap 8px）──────────────────────

/**
 * 卡体骨架（Q1 吸底，2026-11-20 拍板）：内容区内部滚动 + 动作行恒吸底可见。
 * 长选项/长指令卡超出槽高时提交行不再被推出可视区（与验收卡满屏态同构；
 * 无高度约束的宿主〔普通会话直挂〕下自然高度，行为不变）。
 */
function CardBody({ children, actions }: { children: React.ReactNode; actions: React.ReactNode }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-3 py-2.5">
        {children}
      </div>
      <div className="flex shrink-0 flex-col gap-2 border-t border-subtle px-3 py-2">{actions}</div>
    </div>
  );
}

/** 卡内错误行：答复/验收 IPC 失败的人话反馈（错误路径必须有可见出口） */
function ErrorLine({ error }: { error: string | null }) {
  if (error === null) return null;
  return (
    <div className="border-t border-subtle bg-surface-1 px-3 py-1.5 text-[11px] text-status-error">
      {error}
    </div>
  );
}

/** 新工具门卡（2026-12-27 权限模型 P1 / 预览已确认）：资源类型 / 规范路径 / diff 折叠 / 命令 / 五按钮 */
function PermissionToolGateBody({
  row,
  permission,
  toolName,
  now,
  onError,
}: {
  row: HumanRequestRow;
  permission: ToolGatePermissionView;
  toolName: string | null;
  now: number;
  onError: (msg: string) => void;
}) {
  const answer = useHumanStore((s) => s.answer);
  const [diffExpanded, setDiffExpanded] = useState(true);
  const warn = isWarn(row, now);
  const resource = permission.resource;

  const submit = (input: HumanAnswerInput): void => {
    void answer(row.id, input).catch((err: unknown) => {
      onError(err instanceof Error ? err.message : String(err));
    });
  };

  const kindLabel = permissionKindLabel(resource.kind, toolName, resource.command !== undefined);
  const hasSession = permission.scopes.includes('session');
  const hasWorkspace = permission.scopes.includes('workspace');
  const unavailableNote = permissionUnavailableNote(hasSession, hasWorkspace);
  const diff = resource.diff;
  const showBinary =
    diff === undefined &&
    resource.kind === 'file_write' &&
    (toolName === 'write_file' || toolName === 'edit_file');
  const diffLines = diff !== undefined && diff.text !== '' ? diff.text.split('\n') : [];
  const neutralBtn = 'border border-strong bg-surface-1 text-primary hover:bg-surface-3';
  const disabledBtn =
    'disabled:border-subtle disabled:bg-surface-2 disabled:text-disabled disabled:opacity-100';

  return (
    <CardBody
      actions={
        <>
          <div className="flex flex-wrap items-center gap-[7px]">
            <Button
              variant="danger-outline"
              size="sm"
              className={BTN_SM}
              onClick={() => submit({ decision: 'deny' })}
            >
              拒绝
            </Button>
            <Button
              variant="primary"
              size="sm"
              className={cn(BTN_SM, disabledBtn)}
              disabled={!permission.scopes.includes('once')}
              onClick={() => submit({ decision: 'approve', scope: 'once' })}
            >
              只这一次
            </Button>
            <Button
              size="sm"
              className={cn(BTN_SM, neutralBtn, disabledBtn)}
              disabled={!hasSession}
              onClick={() => submit({ decision: 'approve', scope: 'session' })}
            >
              本会话
            </Button>
            <Button
              size="sm"
              className={cn(BTN_SM, neutralBtn, disabledBtn)}
              disabled={!hasWorkspace}
              onClick={() => submit({ decision: 'approve', scope: 'workspace' })}
            >
              本工作空间
            </Button>
            <Button
              size="sm"
              className={cn(BTN_SM, neutralBtn, disabledBtn)}
              disabled={!permission.scopes.includes('forever')}
              onClick={() => submit({ decision: 'approve', scope: 'forever' })}
            >
              永久
            </Button>
          </div>
          {unavailableNote !== null && (
            <p className="text-[11px] leading-4 text-tertiary">{unavailableNote}</p>
          )}
        </>
      }
    >
      {isRemoteRow(row) && <RemoteAnswerHint row={row} />}
      {warn && (
        <div className="text-[11px] leading-4 text-tertiary">
          {TIMEOUT_POLICY_HINT[row.timeoutPolicy]}
        </div>
      )}
      <div className="grid grid-cols-[72px_minmax(0,1fr)] items-start gap-2 text-[12px]">
        <span className="text-[11px] text-tertiary">资源类型</span>
        <span className="min-w-0 break-all text-primary">{kindLabel}</span>
      </div>
      {resource.kind === 'network' && resource.host !== undefined && (
        <div className="grid grid-cols-[72px_minmax(0,1fr)] items-start gap-2 text-[12px]">
          <span className="text-[11px] text-tertiary">主机</span>
          <span className="min-w-0 break-all font-mono text-[11px] leading-[1.6] text-primary">
            {resource.host}
          </span>
        </div>
      )}
      {resource.targets.length === 1 && (
        <div className="grid grid-cols-[72px_minmax(0,1fr)] items-start gap-2 text-[12px]">
          <span className="text-[11px] text-tertiary">规范路径</span>
          <span className="min-w-0 break-all font-mono text-[11px] leading-[1.6] text-primary">
            {resource.targets[0]!.canonical}
          </span>
        </div>
      )}
      {resource.targets.length > 1 && (
        <>
          <div className="text-[11px] text-tertiary">{`规范路径 · ${resource.targets.length} 个目录`}</div>
          <div className="break-all rounded-[5px] bg-surface-2 px-[9px] py-[7px] font-mono text-[11px] leading-[1.6] text-primary">
            {resource.targets.map((target, i) => (
              <div key={`${target.canonical}-${i}`}>{target.canonical}</div>
            ))}
          </div>
        </>
      )}
      {(diff !== undefined || showBinary) && (
        <>
          <button
            type="button"
            aria-expanded={diffExpanded}
            onClick={() => setDiffExpanded((v) => !v)}
            className="flex items-center justify-between text-[11px] font-semibold text-secondary"
          >
            <span className="flex items-center gap-1">
              {diffExpanded ? (
                <ChevronDown size={12} strokeWidth={1.75} aria-hidden />
              ) : (
                <ChevronRight size={12} strokeWidth={1.75} aria-hidden />
              )}
              文件变更
            </span>
            <span>{diffExpanded ? '已展开' : '已折叠'}</span>
          </button>
          {diffExpanded && diff !== undefined && (
            <pre className="whitespace-pre-wrap break-words rounded-[5px] bg-surface-2 px-[9px] py-[7px] font-mono text-[11px] leading-[1.6] text-primary">
              {diffLines.map((line, i) => (
                <div
                  key={i}
                  className={
                    line.startsWith('-')
                      ? 'text-status-error'
                      : line.startsWith('+')
                        ? 'text-status-success'
                        : undefined
                  }
                >
                  {line === '' ? ' ' : line}
                </div>
              ))}
              {diff.truncated && <div className="text-tertiary">… 差异过长，已截断</div>}
            </pre>
          )}
          {diffExpanded && showBinary && (
            <div className="rounded-[5px] bg-surface-2 px-[9px] py-[7px] text-[12px] leading-[1.6] text-secondary">
              二进制文件，无法展示文本差异。
            </div>
          )}
        </>
      )}
      {resource.command !== undefined && resource.command !== '' && (
        <>
          <div className="text-[11px] text-tertiary">命令</div>
          <pre className="whitespace-pre-wrap break-words rounded-[5px] bg-surface-2 px-[9px] py-[7px] font-mono text-[11px] leading-[1.6] text-primary">{`$ ${resource.command}`}</pre>
        </>
      )}
    </CardBody>
  );
}

function ToolGateBody({ row, now, onError }: {
  row: HumanRequestRow;
  now: number;
  onError: (msg: string) => void;
}) {
  const answer = useHumanStore((s) => s.answer);
  const gate = parseToolGate(row);
  const permission = parsePermission(row);
  const db = parseDbGate(row);
  const warn = isWarn(row, now);

  if (permission !== null) {
    return (
      <PermissionToolGateBody
        row={row}
        permission={permission}
        toolName={gate?.toolName ?? null}
        now={now}
        onError={onError}
      />
    );
  }

  const submit = (input: HumanAnswerInput): void => {
    void answer(row.id, input).catch((err: unknown) => {
      onError(err instanceof Error ? err.message : String(err));
    });
  };

  return (
    <CardBody
      actions={
      <div className="flex flex-wrap items-center gap-[7px]">
        <Button
          variant="primary"
          size="sm"
          className={BTN_SM}
          onClick={() => submit({ decision: 'approve' })}
        >
          允许本次
        </Button>
        {/* db 写不可逆（spec §5.2②）：无「允许本会话」——每次写都须人工批准 */}
        {db === null && (
          <Button
            size="sm"
            className={cn(BTN_SM, 'border border-strong bg-surface-1 text-primary hover:bg-surface-3')}
            onClick={() =>
              // scope 约定（plan T22 brief）：approve 决策恒 approve，会话级授权
              // 用 text='scope:session' 注记区分（主进程 handleToolGateAnswer 当前
              // 对 approve 统一 grantWriteDirs('session')，注记供 P2 精细化消费）
              submit({ decision: 'approve', text: 'scope:session' })
            }
          >
            允许本会话
          </Button>
        )}
        <Button
          variant="danger-outline"
          size="sm"
          className={BTN_SM}
          onClick={() => submit({ decision: 'deny' })}
        >
          拒绝
        </Button>
      </div>
      }
    >
      {isRemoteRow(row) && <RemoteAnswerHint row={row} />}
      {/* 描述行（未决态）/ 超时策略行（预警态，预览 1B 互换） */}
      <div className="text-[11px] leading-4 text-tertiary">
        {warn
          ? TIMEOUT_POLICY_HINT[row.timeoutPolicy]
          : db !== null
            ? `${db.opClass} 写请求 · 连接 ${db.connection}`
            : gate !== null
              ? `${gate.toolName} 工具请求写入 ${gate.dirs.length} 个目录。`
              : row.prompt}
      </div>
      {db !== null && <CmdBlock command={`$ ${db.sql}`} />}
      {db === null && gate !== null && <CmdBlock command={`$ ${gate.command}`} />}
      {db === null && gate !== null && <Chips items={gate.dirs} />}
      {!warn && <div className="h-px bg-border-subtle" />}
    </CardBody>
  );
}

function QuestionBody({ row, onError }: {
  row: HumanRequestRow;
  onError: (msg: string) => void;
}) {
  const answer = useHumanStore((s) => s.answer);
  const options = parseOptions(row);
  const multi = isMultiSelectQuestion(row);
  // 2026-11-30：默认一个都不选——旧版用 options[0] 预选，用户写自己的想法时答复
  // 仍带「已选：首项」，模型照着选项执行（验收实录）。清空出口见下方提示行。
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [text, setText] = useState('');
  const trimmed = text.trim();
  const canSubmit = options === null ? trimmed !== '' : selected.size > 0 || trimmed !== '';

  const toggle = (id: string): void => {
    setSelected((prev) => {
      if (!multi) return prev.has(id) ? new Set() : new Set([id]);
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const submit = (): void => {
    const picked = options !== null ? [...selected] : [];
    void answer(row.id, {
      ...(picked.length > 0 ? { selected: picked } : {}),
      ...(trimmed !== '' ? { text: trimmed } : {}),
    }).catch((err: unknown) => {
      onError(err instanceof Error ? err.message : String(err));
    });
  };

  return (
    <CardBody
      actions={
      <div className="flex flex-col gap-1.5">
        {/* 提示行放动作区顶部（2026-11-30 实现修正）：卡体内容内部滚动，
            放选项下方会被滚出视口——「取消选择」必须恒可见 */}
        {options !== null && (
          <div className="text-[11px] leading-[1.6] text-tertiary">
            {selected.size > 0 ? (
              <>
                已选 {selected.size} 项 ·{' '}
                <button
                  type="button"
                  onClick={() => setSelected(new Set())}
                  className="text-accent-600 hover:underline dark:text-accent-300"
                >
                  {multi ? '清除全部' : '取消选择'}
                </button>
              </>
            ) : (
              '不选也可以——直接在下面写下你的答复'
            )}
          </div>
        )}
        <div className="flex items-center gap-2">
          <input
            aria-label="回答"
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder={options === null ? '回答（必填）…' : '回答（可选）…'}
            className="h-[30px] flex-1 rounded-md border border-subtle bg-surface-2 px-[9px] text-xs text-primary placeholder:text-tertiary focus:border-focus focus:outline-none"
          />
          <Button variant="primary" size="sm" className={BTN_SM} disabled={!canSubmit} onClick={submit}>
            提交
          </Button>
        </div>
      </div>
      }
    >
      {isRemoteRow(row) && <RemoteAnswerHint row={row} />}
      <RelatedTaskBlock row={row} />
      <div className="text-xs leading-[1.7] text-primary">{row.prompt}</div>
      {options?.map((opt) => {
        const on = selected.has(opt.id);
        return (
          <button
            key={opt.id}
            type="button"
            aria-pressed={on}
            onClick={() => toggle(opt.id)}
            className={cn(
              'flex items-start gap-2 rounded-[7px] border px-[9px] py-[7px] text-left text-[11.5px]',
              on ? 'border-focus bg-surface-active' : 'border-subtle hover:border-strong',
            )}
          >
            <span
              aria-hidden
              className={cn(
                'mt-px flex h-3.5 w-3.5 shrink-0 items-center justify-center border',
                multi ? 'rounded-[3.5px]' : 'rounded-full',
                on
                  ? multi
                    ? 'border-accent-500 bg-accent-500'
                    : 'border-[4px] border-accent-500'
                  : 'border-strong',
              )}
            >
              {multi && on && <Check size={10} strokeWidth={3} className="text-inverse" />}
            </span>
            <span>
              <span className="text-[11.5px] font-semibold text-primary">{opt.label}</span>
              {opt.description !== undefined && (
                <span className="mt-px block text-[11px] leading-4 text-tertiary">
                  {opt.description}
                </span>
              )}
            </span>
          </button>
        );
      })}
    </CardBody>
  );
}

function ManualActionBody({ row, now, onError }: {
  row: HumanRequestRow;
  now: number;
  onError: (msg: string) => void;
}) {
  const answer = useHumanStore((s) => s.answer);
  const steps = parseSteps(row);
  const warn = isWarn(row, now);
  // 步骤勾选是纯本地跟踪态（预览「本地勾选态」），不落库不进答复载荷
  const [done, setDone] = useState<Set<string>>(new Set());
  // Q3（2026-11-20 拍板）：结果文本域默认展开——manual_action 的核心回收物是
  // 执行结果正文（T-064 实录：只回「已完成」决定导致 B 零信息追问回收形态）
  const [result, setResult] = useState('');

  const submit = (completed: boolean): void => {
    void answer(row.id, {
      completed,
      text: result.trim() !== '' ? result.trim() : undefined,
    }).catch((err: unknown) => {
      onError(err instanceof Error ? err.message : String(err));
    });
  };

  return (
    <CardBody
      actions={
      <>
      <textarea
        aria-label="执行结果 / 情况说明"
        value={result}
        onChange={(e) => setResult(e.target.value)}
        placeholder="粘贴执行结果 / 告知情况（随「已完成」带回给 agent）…"
        className="min-h-[64px] w-full resize-y rounded-md border border-subtle bg-surface-2 px-[9px] py-[7px] text-xs leading-[1.6] text-primary placeholder:text-tertiary focus:border-focus focus:outline-none"
      />
      <div className="flex flex-wrap items-center gap-[7px]">
        <Button variant="primary" size="sm" className={BTN_SM} onClick={() => submit(true)}>
          已完成，继续
        </Button>
        <Button
          size="sm"
          className={cn(BTN_SM, 'border border-strong bg-surface-1 text-primary hover:bg-surface-3')}
          onClick={() => submit(false)}
        >
          我做不到 / 转交
        </Button>
      </div>
      </>
      }
    >
      {isRemoteRow(row) && <RemoteAnswerHint row={row} />}
      <RelatedTaskBlock row={row} />
      <div className="text-xs leading-[1.7] text-primary">
        {warn ? TIMEOUT_POLICY_HINT[row.timeoutPolicy] : row.prompt}
      </div>
      {steps?.map((step) => {
        const checked = done.has(step.id);
        return (
          <button
            key={step.id}
            type="button"
            onClick={() =>
              setDone((prev) => {
                const next = new Set(prev);
                if (next.has(step.id)) next.delete(step.id);
                else next.add(step.id);
                return next;
              })
            }
            className="flex items-start gap-[7px] text-left text-[11.5px] leading-[1.6] text-primary"
          >
            <span
              aria-hidden
              className={cn(
                'mt-px flex h-[13px] w-[13px] shrink-0 items-center justify-center rounded-[3px] border',
                checked ? 'border-status-success bg-status-success' : 'border-strong',
              )}
            >
              {checked && <Check size={10} strokeWidth={2.5} className="text-inverse" aria-hidden />}
            </span>
            <span>{step.label}</span>
          </button>
        );
      })}
      {!warn && <div className="h-px bg-border-subtle" />}
    </CardBody>
  );
}

/** 长交付说明折叠阈值（行数/字数启发式，jsdom 可测；spec DEC-22） */
const SUMMARY_COLLAPSE_LINES = 12;
const SUMMARY_COLLAPSE_CHARS = 600;

/** 镜像交付物截断标记（旧执行节点/旧 hub 上报缺 deliverable 时由镜像消费写入） */
function isTruncatedMirror(row: HumanRequestRow): boolean {
  const parsed = parseJson(row.payloadJson);
  if (typeof parsed !== 'object' || parsed === null) return false;
  return (parsed as { remote?: { truncated?: unknown } }).remote?.truncated === true;
}

function DeliverableBlock({ payload, fallback, truncated, fullscreen = false }: {
  payload: AcceptancePayload | null;
  fallback: string;
  truncated: boolean;
  /** 满屏态：不做行数折叠（用户已显式要求看全文） */
  fullscreen?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const body = payload?.summary ?? fallback;
  const long =
    !fullscreen &&
    (body.split('\n').length > SUMMARY_COLLAPSE_LINES || body.length > SUMMARY_COLLAPSE_CHARS);
  return (
    <div className="flex flex-col gap-2">
      <div className="text-[11px] font-medium text-tertiary">交付说明</div>
      <div
        className={cn(
          'text-[11.5px] leading-[1.7] text-primary',
          long && !expanded && 'max-h-[14rem] overflow-hidden',
        )}
      >
        <MarkdownBody>{body}</MarkdownBody>
      </div>
      {long && (
        <button
          type="button"
          className="self-start text-[11px] text-accent-600 hover:underline dark:text-accent-300"
          onClick={() => setExpanded((v) => !v)}
        >
          {expanded ? '收起' : '展开全文'}
        </button>
      )}
      {payload !== null && payload.files.length > 0 && (
        <div className="flex flex-col gap-1">
          <div className="text-[11px] font-medium text-tertiary">文件</div>
          <Chips items={payload.files} />
        </div>
      )}
      {payload !== null && payload.artifacts.length > 0 && (
        <div className="flex flex-col gap-1">
          <div className="text-[11px] font-medium text-tertiary">产物</div>
          {payload.artifacts.map((a) => (
            <div key={a.label} className="flex items-start gap-1.5 text-[11.5px] text-secondary">
              <CircleCheck
                size={12}
                strokeWidth={1.75}
                aria-hidden
                className="mt-0.5 shrink-0 text-status-success"
              />
              <span className="whitespace-pre-wrap break-words">
                {a.label}
                {a.value !== '' ? `：${a.value}` : ''}
              </span>
            </div>
          ))}
        </div>
      )}
      {truncated && (
        <p className="text-[10.5px] text-status-warning" role="alert">
          交付内容经旧版通道截断，完整内容请在执行节点查看
        </p>
      )}
    </div>
  );
}

type AcceptanceAction = 'continue' | 'reject';

function AcceptanceBody({ row, onError, onRemoteWarning, fullscreen = false }: {
  row: HumanRequestRow;
  onError: (msg: string) => void;
  /** S6：远端通知失败人话上抛面板级警示条（卡片随重拉消失，警示需存活） */
  onRemoteWarning: (msg: string | null) => void;
  fullscreen?: boolean;
}) {
  const loadPending = useHumanStore((s) => s.loadPending);
  const payload = parseAcceptance(row);
  const truncated = isTruncatedMirror(row);
  const [action, setAction] = useState<AcceptanceAction | null>(null);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirmFinish, setConfirmFinish] = useState(false);

  /** 三个动作都走 task 通道（acceptance 不走 human.answer）：答复落库后
   *  human:changed 推送刷新面板；remoteWarning 经面板警示条存活呈现 */
  const operate = (fn: () => Promise<{ remoteWarning?: string } | void>): void => {
    setBusy(true);
    fn()
      .then((res) => {
        const warning =
          res && typeof res === 'object' && typeof res.remoteWarning === 'string'
            ? res.remoteWarning
            : null;
        onRemoteWarning(warning);
        setAction(null);
        setText('');
        return loadPending(row.sessionId);
      })
      .catch((err: unknown) => onError(err instanceof Error ? err.message : String(err)))
      .finally(() => setBusy(false));
  };

  if (row.taskId === null || row.canDecide === false) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="min-h-0 flex-1 overflow-y-auto px-3 pt-1.5 pb-2">
          <DeliverableBlock payload={payload} fallback={row.prompt} truncated={truncated} fullscreen={fullscreen} />
        </div>
        <p className="shrink-0 border-t border-subtle px-3 py-2 text-[10.5px] text-tertiary">
          {row.originNodeName !== null && row.originNodeName !== undefined
            ? `等待发起方在 ${row.originNodeName} 上裁决，结果会显示在这里`
            : '等待发起方裁决，结果会显示在这里'}
        </p>
      </div>
    );
  }

  const expandLabel = action === 'continue' ? '下一步要求' : '驳回理由';

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="relative flex min-h-0 flex-1 flex-col">
        <div
          data-testid="acceptance-scroll"
          className="min-h-0 flex-1 overflow-y-auto px-3 pt-1.5 pb-3"
        >
          <DeliverableBlock payload={payload} fallback={row.prompt} truncated={truncated} fullscreen={fullscreen} />
        </div>
        <div
          aria-hidden
          className="pointer-events-none absolute inset-x-0 bottom-0 h-6 bg-gradient-to-t from-canvas to-transparent"
        />
      </div>
      <div data-testid="acceptance-footer" className="shrink-0 border-t border-subtle px-3 pt-2 pb-2.5">
      <div className="flex flex-wrap items-center gap-[7px]">
        <Button
          variant="primary"
          size="sm"
          className={BTN_SM}
          disabled={busy}
          onClick={() => {
            setAction('continue');
            setText('');
          }}
        >
          继续
        </Button>
        <Button
          size="sm"
          className={cn(BTN_SM, 'border border-strong bg-surface-1 text-primary hover:bg-surface-3')}
          disabled={busy}
          onClick={() => setConfirmFinish(true)}
        >
          完成
        </Button>
        <Button
          variant="danger-outline"
          size="sm"
          className={BTN_SM}
          disabled={busy}
          onClick={() => {
            setAction('reject');
            setText('');
          }}
        >
          驳回
        </Button>
      </div>
      <p className="pt-1.5 text-[10.5px] text-tertiary">
        继续 = 认可本轮，按你的要求让它再跑一轮（任务继续）· 完成 = 结束任务（不可撤销）· 驳回 = 退回重做
      </p>
      {action !== null && (
        <div className="flex flex-col gap-1.5">
          <textarea
            aria-label={expandLabel}
            value={text}
            onChange={(e) => setText(e.target.value)}
            rows={2}
            placeholder={
              action === 'continue' ? '写清下一步要它做什么（必填）…' : '写清退回原因（必填）…'
            }
            className="w-full resize-none rounded-md border border-subtle bg-surface-2 px-[9px] py-[7px] text-xs leading-[1.6] text-primary placeholder:text-tertiary focus:border-focus focus:outline-none"
          />
          <div className="flex items-center gap-[7px]">
            <Button
              variant="primary"
              size="sm"
              className={BTN_SM}
              disabled={busy || text.trim() === ''}
              onClick={() =>
                operate(
                  action === 'continue'
                    ? () => ipc.task.continue(row.taskId!, text.trim())
                    : () => ipc.task.reject(row.taskId!, text.trim()),
                )
              }
            >
              {action === 'continue' ? '发送要求并继续' : '确认驳回'}
            </Button>
            <Button variant="ghost" size="sm" className={BTN_SM} onClick={() => setAction(null)}>
              取消
            </Button>
          </div>
        </div>
      )}
      {confirmFinish && (
        <ConfirmDialog
          title="验收完成"
          message={`将结束任务${row.prompt !== '' ? `「${row.prompt}」` : ''}，完成后不可撤销。`}
          confirmLabel="确认完成"
          onConfirm={() => operate(() => ipc.task.accept(row.taskId!))}
          onClose={() => setConfirmFinish(false)}
        />
      )}
      </div>
    </div>
  );
}

// ── 单卡（头 + 体；超时预警态边框 warning，#8）──────────────────────────────

function KindCard({ row, now, onRemoteWarning, fullscreen = false, onToggleFullscreen }: {
  row: HumanRequestRow;
  now: number;
  onRemoteWarning: (msg: string | null) => void;
  fullscreen?: boolean;
  onToggleFullscreen?: () => void;
}) {
  const [error, setError] = useState<string | null>(null);
  const onError = (msg: string): void => setError(msg);

  // CONTRACT #4/#5：peer 镜像干预行 → 中性卡同位替换（无操作钮；acceptance
  // 不替换——平行组发起方保留验收权）
  if (row.peerMirror === true && row.kind !== 'acceptance') {
    return (
      <div data-testid={`human-card-${row.id}`} className="flex min-h-0 flex-1 flex-col overflow-hidden bg-canvas">
        <CardHead row={row} now={now} />
        <PeerNeutralCard row={row} />
      </div>
    );
  }

  // Q1（2026-11-20 拍板）：全部 kind 吸底同构（头部固定 + 内容滚动 + 动作行
  // 恒可见）；无高度约束宿主下自然高度，行为不变
  const rootClass = 'flex min-h-0 flex-1 flex-col overflow-hidden bg-canvas';
  return (
    <div data-testid={`human-card-${row.id}`} className={rootClass}>
      <CardHead
        row={row}
        now={now}
        extraAction={
          row.kind === 'acceptance' && onToggleFullscreen !== undefined ? (
            <button
              type="button"
              aria-label={fullscreen ? '还原' : '满屏查看'}
              title={fullscreen ? '还原（Esc）' : '满屏查看交付内容'}
              onClick={onToggleFullscreen}
              className="ml-[2px] flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-tertiary hover:bg-surface-3 hover:text-primary"
            >
              {fullscreen ? (
                <Minimize2 size={16} strokeWidth={1.75} aria-hidden />
              ) : (
                <Maximize2 size={16} strokeWidth={1.75} aria-hidden />
              )}
            </button>
          ) : undefined
        }
      />
      {row.kind === 'tool_gate' && <ToolGateBody row={row} now={now} onError={onError} />}
      {row.kind === 'question' && <QuestionBody row={row} onError={onError} />}
      {row.kind === 'manual_action' && <ManualActionBody row={row} now={now} onError={onError} />}
      {row.kind === 'acceptance' && (
        <AcceptanceBody
          row={row}
          onError={onError}
          onRemoteWarning={onRemoteWarning}
          fullscreen={fullscreen}
        />
      )}
      <ErrorLine error={error} />
    </div>
  );
}

// ── 折叠行（#10）与堆叠头（#9）──────────────────────────────────────────────

function CollapsedRow({ row, now, onExpand }: {
  row: HumanRequestRow;
  now: number;
  onExpand: () => void;
}) {
  const meta = KIND_META[row.kind];
  return (
    <button
      type="button"
      data-testid={`human-collapsed-${row.id}`}
      onClick={onExpand}
      className="flex h-9 w-full items-center gap-2 border-t border-subtle bg-surface-1 px-2.5 text-xs text-secondary hover:bg-surface-2"
    >
      <Badge tone={meta.badgeTone}>{meta.label}</Badge>
      <span className="min-w-0 flex-1 truncate text-left">
        {row.title}
        {isRemoteRow(row) && (
          <span className="text-tertiary">（来自 {remoteNodeLabel(row)}）</span>
        )}
      </span>
      <span className="whitespace-nowrap text-[11px] text-tertiary">
        等待 {elapsedMinutes(row, now)} 分钟
      </span>
      <ChevronRight size={14} strokeWidth={1.75} aria-hidden className="shrink-0 text-tertiary" />
    </button>
  );
}

function StackHead({ rows, now }: { rows: HumanRequestRow[]; now: number }) {
  // 最早超时预警时刻：有 deadline 的行里最近的剩余分钟（无 deadline 行不参与）
  const earliest = rows.reduce<number | null>((min, r) => {
    if (r.deadlineAt === null) return min;
    const remain = Math.max(0, Math.ceil((r.deadlineAt - now) / 60_000));
    return min === null ? remain : Math.min(min, remain);
  }, null);
  return (
    <div
      data-testid="human-stack-head"
      className="flex h-8 items-center gap-1.5 bg-status-warning-tint px-2.5 text-xs font-semibold text-status-warning"
    >
      <ChevronDown size={14} strokeWidth={1.75} aria-hidden />
      等待中 {rows.length} 项
      {earliest !== null && (
        <span className="ml-auto text-[11px] font-normal">最早 {earliest} 分钟后超时预警</span>
      )}
    </div>
  );
}

// ── 面板主体 ────────────────────────────────────────────────────────────────

export function HumanRequestPanel({ sessionId, onAcceptanceFullscreenChange, excludeKinds }: {
  sessionId: string;
  /** 验收卡满屏态上抛（面板据此把流域让位给卡片——方案 V1） */
  onAcceptanceFullscreenChange?: (expanded: boolean) => void;
  /**
   * 不在此会话面板呈现的 kind（2026-11-19）：本机任务执行会话排除 acceptance
   * ——本地执行无跨节点交付审查语义，裁决归看板任务详情（TaskDetailPanel #21）；
   * tool_gate/question/manual_action 等执行交互不受影响。
   */
  excludeKinds?: readonly HumanRequestKind[];
}) {
  const rows = useHumanStore((s) => s.pendingBySession.get(sessionId));
  const loadPending = useHumanStore((s) => s.loadPending);
  const initSubscriptions = useHumanStore((s) => s.initSubscriptions);
  const [now, setNow] = useState(() => Date.now());
  // 展开卡 id：默认首卡（预览 1C）；答完/刷新后 expandedId 不在列表时回落首卡
  const [expandedId, setExpandedId] = useState<string | null>(null);
  // S6 远端验收/打回通知失败人话（面板级——卡片随重拉消失，警示条跨重拉存活）
  const [remoteWarning, setRemoteWarning] = useState<string | null>(null);
  // 验收卡满屏（V1：覆盖流域，标题行保留）；不持久化，换卡即还原
  const [fullscreen, setFullscreen] = useState(false);

  // 订阅只装一次（幂等）；会话切换重拉 pending
  useEffect(() => {
    initSubscriptions();
  }, [initSubscriptions]);
  useEffect(() => {
    void loadPending(sessionId);
  }, [sessionId, loadPending]);

  // 剩余时间 / 等待时长的分钟级刷新
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), TICK_MS);
    return () => window.clearInterval(timer);
  }, []);

  // rows 未到位（会话未跟踪）→ 空数组；useMemo 稳定引用，防 expanded 重算抖动
  const pending = useMemo(
    () => (rows ?? []).filter((r) => !(excludeKinds?.includes(r.kind) ?? false)),
    [rows, excludeKinds],
  );
  const expanded = useMemo(() => {
    const found = pending.find((r) => r.id === expandedId);
    return found ?? pending[0] ?? null;
  }, [pending, expandedId]);

  useEffect(() => {
    onAcceptanceFullscreenChange?.(fullscreen);
  }, [fullscreen, onAcceptanceFullscreenChange]);
  useEffect(() => {
    setFullscreen(false);
  }, [expanded?.id]);
  useEffect(() => {
    if (!fullscreen) return undefined;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setFullscreen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [fullscreen]);

  // 空态仍可能挂着远端验收警示（S6 remoteWarning——acceptance 卡随重拉消失，
  // 警示条需存活到下一次成功操作清除）
  if (pending.length === 0 && remoteWarning === null) return null;
  const rest = pending.filter((r) => r.id !== expanded?.id);
  return (
    <div
      data-testid="human-request-panel"
      className={cn('flex min-h-0 flex-1 flex-col border-t border-subtle bg-surface-1 px-3 pt-3')}
    >
      {remoteWarning !== null && (
        <div
          data-testid="human-remote-warning"
          className="mb-2 flex items-start gap-1.5 rounded-md bg-status-error-tint px-2.5 py-2 text-[11px] leading-4 text-status-error"
        >
          {remoteWarning}
        </div>
      )}
      {pending.length > 0 && (
        <div
          className={cn(
            'flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg bg-canvas shadow-[0_4px_16px_rgba(0,0,0,0.10)]',
            expanded !== null && isWarn(expanded, now) ? 'border-status-warning' : 'border-strong',
          )}
        >
          {pending.length >= 2 && <StackHead rows={pending} now={now} />}
          {/* key=requestId：换卡强制重挂载——同 kind 卡复用实例会让 body 内
              useState（选中/草稿/理由/勾选/error）跨卡串值 */}
          {expanded !== null && (
            <KindCard
              key={expanded.id}
              row={expanded}
              now={now}
              onRemoteWarning={setRemoteWarning}
              fullscreen={fullscreen}
              onToggleFullscreen={() => setFullscreen((v) => !v)}
            />
          )}
          {rest.map((r) => (
            <CollapsedRow key={r.id} row={r} now={now} onExpand={() => setExpandedId(r.id)} />
          ))}
        </div>
      )}
    </div>
  );
}
