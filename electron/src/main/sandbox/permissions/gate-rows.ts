// tool_gate 人工请求行插入与两类通知 sink 的单点（设计 2026-12-26 §8.1 / §8.6）。
// write-blocked-emit（旧写授权卡）与 PermissionService（统一权限申请）共用本模块：
// 前者保留旧 toolGate 载荷与旧标题文案，后者附带 permission 扩展载荷并给非写资源准确文案。
import { insertHumanRequest, type HumanRequestRow } from '../../storage/tasks/human-requests-repo';
import { logger } from '../../logger';
import type { PermissionPathTarget, PermissionResourceView, PermissionScope } from './types';

/** 落行后回调（hub 远端干预桥外发 request_created；no-op 默认） */
let rowSink: ((row: HumanRequestRow) => void) | null = null;
/** 落行 / 过期后回调（human:changed 推送；no-op 默认） */
let humanSink: ((row: HumanRequestRow, kind: 'inserted' | 'expired') => void) | null = null;

export function setToolGateRowSink(fn: ((row: HumanRequestRow) => void) | null): void {
  rowSink = fn;
}

export function setToolGateHumanSink(
  fn: ((row: HumanRequestRow, kind: 'inserted' | 'expired') => void) | null,
): void {
  humanSink = fn;
}

export function notifyToolGateHuman(row: HumanRequestRow, kind: 'inserted' | 'expired'): void {
  try {
    humanSink?.(row, kind);
  } catch (error) {
    logger.warn('权限请求状态推送失败', { error: error instanceof Error ? error.message : String(error) });
  }
}

function emitInserted(row: HumanRequestRow): HumanRequestRow {
  try {
    rowSink?.(row);
  } catch (error) {
    logger.warn('权限请求外发失败', { error: error instanceof Error ? error.message : String(error) });
  }
  notifyToolGateHuman(row, 'inserted');
  return row;
}

function titleForPermission(resource: PermissionResourceView, toolName: string, command: string): string {
  switch (resource.kind) {
    case 'file_write':
    case 'external_directory':
      return `写授权：${command.slice(0, 60)}`;
    case 'file_read':
      return `读取授权：${(command || toolName).slice(0, 60)}`;
    case 'command':
      return `命令授权：${(resource.command ?? command).slice(0, 60)}`;
    case 'network':
      return `网络授权：${(resource.host ?? toolName).slice(0, 60)}`;
    case 'open_external':
      return `打开外部应用授权：${toolName.slice(0, 60)}`;
  }
}

function promptForPermission(
  resource: PermissionResourceView,
  toolName: string,
  command: string,
  dirs: string[],
): string {
  switch (resource.kind) {
    case 'file_write':
    case 'external_directory':
      return `${toolName} 需要写入以下资源，请审批：\n${command}\n${dirs.join('\n')}`;
    case 'file_read':
      return `${toolName} 需要读取以下资源，请审批：\n${command}\n${dirs.join('\n')}`;
    case 'command':
      return `${toolName} 请求执行以下命令，请审批：\n${resource.command ?? command}`;
    case 'network':
      return `${toolName} 请求访问网络主机 ${resource.host ?? ''}，请审批：`;
    case 'open_external':
      return `${toolName} 请求打开外部应用，请审批：`;
  }
}

export interface InsertPermissionRequestInput {
  sessionId: string;
  requestId: string;
  toolName: string;
  command: string;
  targets: PermissionPathTarget[];
  resource: PermissionResourceView;
  scopes: PermissionScope[];
  expiresAt: number;
}

/** 新权限申请落行：payload 同时保留旧 toolGate（旧 UI / 远程）与 permission（统一服务） */
export function insertPermissionRequestRow(input: InsertPermissionRequestInput): HumanRequestRow {
  const dirs = input.targets.map((target) => target.display);
  const row = insertHumanRequest({
    sessionId: input.sessionId,
    kind: 'tool_gate',
    title: titleForPermission(input.resource, input.toolName, input.command),
    prompt: promptForPermission(input.resource, input.toolName, input.command, dirs),
    payloadJson: JSON.stringify({
      toolGate: { toolName: input.toolName, command: input.command, dirs },
      permission: {
        requestId: input.requestId,
        resource: input.resource,
        scopes: input.scopes,
        expiresAt: input.expiresAt,
        version: 1,
      },
    }),
    deadlineAt: input.expiresAt,
    timeoutPolicy: 'deny_and_wrap',
  });
  return emitInserted(row);
}

export interface InsertToolGateRowInput {
  sessionId: string;
  toolName: string;
  command: string;
  dirs: string[];
  deadlineAt: number;
  permission?: {
    requestId: string;
    resource: PermissionResourceView;
    scopes: PermissionScope[];
    expiresAt: number;
    version: 1;
  };
}

/** 旧写授权卡落行（无 permission 载荷时保持旧文案与旧行为逐字不变） */
export function insertToolGateRow(input: InsertToolGateRowInput): HumanRequestRow {
  const legacy = input.permission === undefined;
  const row = insertHumanRequest({
    sessionId: input.sessionId,
    kind: 'tool_gate',
    title: `写授权：${input.command.slice(0, 60)}`,
    prompt: legacy
      ? `bash 命令需要写入以下目录，请审批：\n${input.command}\n${input.dirs.join('\n')}`
      : promptForPermission(
          input.permission!.resource,
          input.toolName,
          input.command,
          input.dirs,
        ),
    payloadJson: JSON.stringify({
      toolGate: { toolName: input.toolName, command: input.command, dirs: input.dirs },
      ...(input.permission ? { permission: input.permission } : {}),
    }),
    deadlineAt: input.deadlineAt,
    timeoutPolicy: 'deny_and_wrap',
  });
  return emitInserted(row);
}
