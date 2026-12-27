// renderer/src/lib/permission-display.ts
//
// 沙箱权限模型 P1 审批面 / 设置页的展示文案单点（2026-12-27 预览已确认）：
// 资源类型 / 授权条目 / 用户规则摘要的中文标签与不可用范围说明共享于此，
// 避免审批卡与设置页各写一份导致文案漂移。
import type { PermissionResourceKind } from '../ipc/types';

/** 资源类型中文标签（新工具门「资源类型」行） */
export const PERMISSION_KIND_LABELS: Record<PermissionResourceKind, string> = {
  file_read: '文件读取',
  file_write: '文件写入',
  external_directory: '外部目录',
  command: '命令',
  network: '网络访问',
  open_external: '打开外部应用',
};

/** 新工具门资源类型标签：bash / run_js 等命令类写申请显示「工作空间外写入 · <工具名>」 */
export function permissionKindLabel(
  kind: PermissionResourceKind,
  toolName: string | null,
  hasCommand: boolean,
): string {
  if ((kind === 'file_write' || kind === 'external_directory') && hasCommand && toolName) {
    return `工作空间外写入 · ${toolName}`;
  }
  return PERMISSION_KIND_LABELS[kind];
}

/**
 * 不可用范围说明（预览定值）：
 *   两者同时不可用 → 合并文案；仅会话 / 仅工作空间分别给对应一句。
 */
export function permissionUnavailableNote(
  hasSession: boolean,
  hasWorkspace: boolean,
): string | null {
  if (!hasSession && !hasWorkspace) return '无法确定会话或工作空间，因此对应范围不可用。';
  if (!hasSession) return '无法确定这条命令属于哪个会话';
  if (!hasWorkspace) return '无法确定这条命令属于哪个工作空间';
  return null;
}

/** 打开外部应用「只这一次」常驻说明（预览定值逐字） */
export const OPEN_EXTERNAL_ONCE_NOTE = '只对接下来这一条 bash 命令生效（用不用都会消耗）';

export interface PermissionEntryDisplay {
  typeLabel: string;
  value: string;
  /** 路径 / 主机 / 命令类值使用 11px 等宽并允许任意换行 */
  mono: boolean;
}

/** 会话 / 工作空间授权条目展示（permissions:listGrants 的 grant 投影） */
export function permissionGrantDisplay(kind: string, display: string): PermissionEntryDisplay {
  switch (kind) {
    case 'open_external':
      return { typeLabel: '打开外部应用', value: '允许打开应用、文件和网址', mono: false };
    case 'file_write':
      return { typeLabel: '文件写入', value: display, mono: true };
    case 'file_read':
      return { typeLabel: '文件读取', value: display, mono: true };
    case 'external_directory':
      return { typeLabel: '外部目录', value: display, mono: true };
    case 'command':
      return { typeLabel: '命令', value: display, mono: true };
    case 'network':
      return { typeLabel: '网络', value: display, mono: true };
    default:
      return { typeLabel: kind, value: display, mono: false };
  }
}

/** 用户规则条目展示：主进程 summary 形如「写入 <path>」「打开外部应用」——按类型拆成标签与值 */
export function permissionRuleDisplay(rule: {
  type: string;
  effect: string;
  summary?: string;
}): PermissionEntryDisplay {
  const effectLabel = rule.effect === 'deny' ? '拒绝' : rule.effect === 'ask' ? '询问' : '允许';
  const prefix = `永久${effectLabel}`;
  const summary = rule.summary ?? '';
  if (rule.type === 'open_external') {
    const value =
      rule.effect === 'deny'
        ? '拒绝打开应用、文件和网址'
        : rule.effect === 'ask'
          ? '询问是否打开应用、文件和网址'
          : '允许打开应用、文件和网址';
    return { typeLabel: `${prefix} · 打开外部应用`, value, mono: false };
  }
  if (rule.type === 'file') {
    if (summary.startsWith('写入 ')) {
      return { typeLabel: `${prefix} · 文件写入`, value: summary.slice(3), mono: true };
    }
    if (summary.startsWith('读取 ')) {
      return { typeLabel: `${prefix} · 文件读取`, value: summary.slice(3), mono: true };
    }
    return { typeLabel: `${prefix} · 文件`, value: summary || '文件规则', mono: true };
  }
  if (rule.type === 'external_directory') {
    return {
      typeLabel: `${prefix} · 外部目录`,
      value: summary.startsWith('外部目录 ') ? summary.slice(5) : summary,
      mono: true,
    };
  }
  if (rule.type === 'command') {
    return {
      typeLabel: `${prefix} · 命令`,
      value: summary.startsWith('命令 ') ? summary.slice(3) : summary,
      mono: true,
    };
  }
  if (rule.type === 'network') {
    return {
      typeLabel: `${prefix} · 网络`,
      value: summary.startsWith('网络 ') ? summary.slice(3) : summary,
      mono: true,
    };
  }
  return { typeLabel: `${prefix} · ${rule.type}`, value: summary, mono: false };
}

/** 撤销确认文案里的授权对象短语：会话 / 工作空间两条路径共用 */
export function permissionRevokePhrase(kind: string, display: string): string {
  switch (kind) {
    case 'open_external':
      return '的打开外部应用授权';
    case 'file_write':
      return `对 ${display} 的写入授权`;
    case 'file_read':
      return `对 ${display} 的读取授权`;
    case 'external_directory':
      return `对 ${display} 的目录访问授权`;
    case 'command':
      return `执行命令 ${display} 的授权`;
    case 'network':
      return `访问 ${display} 的授权`;
    default:
      return `对 ${display} 的授权`;
  }
}
