// electron/src/main/agent/tools/permission-gate.ts
// 文件工具统一权限闸（设计 2026-12-26 §11 / §8.3）：每个写操作之前把 canonical 目标送子进程
// 权限桥 requestPermission；硬边界与 .git 非受保护内部直接预拒（不调桥），受保护配置 /
// 普通越界 / 工作空间内按 resource targets 分档；allow 后把有效授权写进 WorkspaceFS
// （permissionAllows / extraRootDirs 替换语义），deny 返回统一文案。diff 生成与截断也住这里。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { TextDecoder } from 'node:util';
import type { ToolContext } from './types';
import { requestPermission } from './permission-bridge';
import { requestEffectiveNetwork } from './net-trust-bridge';
import {
  foldForCompare,
  isHardForbiddenPath,
} from '../../sandbox/permissions/hard-boundaries';
import {
  matchProtectedConfigAncestor,
  matchProtectedConfigEntry,
  resolveWorkspaceGitProtectedPaths,
} from '../../sandbox/permissions/protected-configs';
import { isSystemRootDeniedPath } from '../../sandbox/permissions/denial-classifier';
import {
  HARD_GENERIC_HINT,
  NO_APPROVABLE_TARGET_HINT,
  hardHintFor,
} from './sandbox-write-hint';
import {
  formatWriteDeniedResult,
  formatWriteTimeoutResult,
} from './write-grant-wait';
import type { PermissionDecision } from '../../sandbox/permissions/protocol';
import type {
  PermissionPathAllow,
  PermissionPathTarget,
  PermissionResourceView,
} from '../../sandbox/permissions/types';

export interface FilePermissionRequest {
  toolName: string;
  /** 全部 write 目标（display 与 canonical 均代表所授目标：受保护条目 / 最近存在目录 / 工作空间 exact） */
  targets: Array<{ path: string }>;
  diff?: { text: string; truncated: boolean } | null;
}
export type FilePermissionResult =
  | { allowed: true; approvedCanonicals: string[] }
  | { allowed: false; message: string };

/** 审批 diff 的原始文本预览读取上限（D2：外部 / 受保护文本文件卡片读不到内容时的安全兜底） */
export const DIFF_PREVIEW_MAX_BYTES = 512 * 1024;
const DIFF_PREVIEW_HEAD_BYTES = 8 * 1024;

/** 审批 diff 上限 8KB（设计 §8.3）；超限截断并标 truncated */
const DIFF_MAX_BYTES = 8 * 1024;

/** 按 UTF-8 字节截断 diff 文本（不拆多字节字符） */
function truncateDiff(text: string): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text, 'utf8') <= DIFF_MAX_BYTES) return { text, truncated: false };
  let out = '';
  let bytes = 0;
  for (const ch of text) {
    const size = Buffer.byteLength(ch, 'utf8');
    if (bytes + size > DIFF_MAX_BYTES) break;
    out += ch;
    bytes += size;
  }
  return { text: out, truncated: true };
}

function splitDiffLines(text: string): string[] {
  if (text.length === 0) return [];
  const lines = text.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/**
 * 写文件 diff（unified 风格简化版：`--- a` / `+++ b` / `@@` / 行前缀）：
 * 新建只有 `+`；覆盖按公共前后缀产出上下文与 `-` / `+` 变更行；超过 8KB 截断。
 */
export function buildWriteFileDiff(
  previous: string | null,
  next: string,
): { text: string; truncated: boolean } {
  const nextLines = splitDiffLines(next);
  if (previous === null) {
    const lines = [
      '--- a',
      '+++ b',
      `@@ -0,0 +1,${nextLines.length} @@`,
      ...nextLines.map((line) => `+${line}`),
    ];
    return truncateDiff(lines.join('\n'));
  }
  const prevLines = splitDiffLines(previous);
  let prefix = 0;
  while (
    prefix < prevLines.length &&
    prefix < nextLines.length &&
    prevLines[prefix] === nextLines[prefix]
  ) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < prevLines.length - prefix &&
    suffix < nextLines.length - prefix &&
    prevLines[prevLines.length - 1 - suffix] === nextLines[nextLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const context = 3;
  const tail = Math.min(context, suffix);
  const contextStart = Math.max(0, prefix - context);
  const oldMiddle = prevLines.slice(prefix, prevLines.length - suffix);
  const newMiddle = nextLines.slice(prefix, nextLines.length - suffix);
  const lines = ['--- a', '+++ b'];
  if (oldMiddle.length === 0 && newMiddle.length === 0) {
    lines.push(`@@ -${prefix + 1},0 +${prefix + 1},0 @@`);
    return truncateDiff(lines.join('\n'));
  }
  const oldStart = contextStart + 1;
  const newStart = contextStart + 1;
  const oldCount = prefix - contextStart + oldMiddle.length + tail;
  const newCount = prefix - contextStart + newMiddle.length + tail;
  lines.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
  for (let i = contextStart; i < prefix; i += 1) lines.push(` ${prevLines[i]}`);
  for (const line of oldMiddle) lines.push(`-${line}`);
  for (const line of newMiddle) lines.push(`+${line}`);
  for (let i = 0; i < tail; i += 1) lines.push(` ${prevLines[prevLines.length - suffix + i]}`);
  return truncateDiff(lines.join('\n'));
}

/** edit_file diff：oldStr 在原文找不到时返回 null（无 diff） */
export function buildEditFileDiff(
  previous: string,
  oldStr: string,
  newStr: string,
): { text: string; truncated: boolean } | null {
  if (!previous.includes(oldStr)) return null;
  return buildWriteFileDiff(previous, previous.replace(oldStr, () => newStr));
}

/** apply_patch diff：直接 patch 文本（截断 8KB） */
export function buildPatchDiff(patchText: string): { text: string; truncated: boolean } {
  return truncateDiff(patchText);
}

const FIXED_DENY_MESSAGES: Record<string, string> = {
  readonly: '只读会话不能申请权限',
  'no-window': '没有可用窗口审批权限申请',
  'runtime-exit': '申请权限的运行时已退出',
  error: '权限申请处理失败',
  invalid: '权限申请无效',
};

/**
 * deny 决策 → 给 LLM 的人话：denied / timeout 沿用旧写门控文案（逐字）；hard 返回固定通用硬
 * 边界提示（具体类别由调用方预检时用 hardHintFor）；readonly / no-window / runtime-exit / error /
 * invalid 返回 decision.message 或固定人话；allow 返回 null。
 */
export function formatPermissionDenied(
  decision: PermissionDecision,
  targets: PermissionPathTarget[],
): string | null {
  if (decision.kind !== 'deny') return null;
  const dirs = targets.map((target) => target.canonical);
  switch (decision.reason) {
    case 'denied':
      return formatWriteDeniedResult(dirs);
    case 'timeout':
      return formatWriteTimeoutResult(dirs);
    case 'hard':
      // 决策不带具体硬边界类别（hit）；固定通用提示（具体类别提示由调用方预检时用 hardHintFor）
      return HARD_GENERIC_HINT;
    case 'readonly':
    case 'no-window':
    case 'runtime-exit':
    case 'error':
    case 'invalid':
      return decision.message.trim().length > 0
        ? decision.message
        : (FIXED_DENY_MESSAGES[decision.reason] ?? '权限申请被拒绝');
  }
}

function nearestExistingDirectory(canonical: string): string {
  let cur = canonical;
  for (;;) {
    try {
      if (fs.statSync(cur).isDirectory()) return cur;
    } catch {
      // 不存在 / 无权限 → 继续上溯
    }
    const parent = path.dirname(cur);
    if (parent === cur) return cur;
    cur = parent;
  }
}

function foldWithin(root: string, target: string): boolean {
  const foldedRoot = foldForCompare(root, process.platform);
  const foldedTarget = foldForCompare(target, process.platform);
  if (foldedTarget === foldedRoot) return true;
  const prefix = foldedRoot.endsWith(path.sep) ? foldedRoot : `${foldedRoot}${path.sep}`;
  return foldedTarget.startsWith(prefix);
}

function safeWorkspaceProtectedPaths(ctx: ToolContext): string[] {
  try {
    if (typeof ctx.wsFs.workspaceProtectedPaths === 'function') return ctx.wsFs.workspaceProtectedPaths();
  } catch {
    // 解析失败降级空列表（不阻断权限闸）
  }
  try {
    return resolveWorkspaceGitProtectedPaths(ctx.workspaceDir);
  } catch {
    return [];
  }
}

function hardFallbackMessage(
  canonicalTargets: Array<{ original: string; canonical: string }>,
  home: string,
  workspaceDir: string,
): string {
  for (const item of canonicalTargets) {
    try {
      const hit = isHardForbiddenPath(item.canonical, 'write', { home, workspaceDir });
      if (hit !== null) return hardHintFor(hit);
    } catch {
      // 忽略解析异常，继续兜底
    }
  }
  return HARD_GENERIC_HINT;
}

/**
 * 审批 diff 的原始文本预览读取（D2，仅用于卡片展示旧内容，**不是读取通路**）：
 * - 硬边界（H1 凭据读、H2 系统目录写、H4 .momo 写）命中 → null；
 * - 工作空间 `.git` 内部非受保护条目（如 .git/index / HEAD / objects）→ null；
 * - 只接受已存在的普通文件、≤512KiB、前 8KB 无 NUL 且整文件合法 UTF-8 → 返回文本，否则 null；
 * - 永远走 fs.promises.readFile，不经内容通道 / 不写盘。
 */
export async function safeReadTextPreviewForDiff(
  ctx: ToolContext,
  filePath: string,
): Promise<string | null> {
  const home = os.homedir();
  const workspaceDir = ctx.workspaceDir;
  const wsFs = ctx.wsFs;
  let canonical: string;
  try {
    canonical = wsFs.resolveCanonicalPath(filePath);
  } catch {
    return null;
  }
  try {
    if (isHardForbiddenPath(canonical, 'read', { home, workspaceDir }) !== null) return null;
    if (isHardForbiddenPath(canonical, 'write', { home, workspaceDir }) !== null) return null;
  } catch {
    return null;
  }
  try {
    const workspaceCanonical = wsFs.resolveCanonicalPath(workspaceDir);
    if (foldWithin(path.join(workspaceCanonical, '.git'), canonical)) {
      const protectedPaths = safeWorkspaceProtectedPaths(ctx);
      let match: ReturnType<typeof matchProtectedConfigEntry> = null;
      try {
        match = matchProtectedConfigEntry(canonical, home, protectedPaths);
      } catch {
        match = null;
      }
      if (match === null) return null;
    }
  } catch {
    return null;
  }
  try {
    const stat = await fs.promises.stat(canonical);
    if (!stat.isFile() || stat.size > DIFF_PREVIEW_MAX_BYTES) return null;
    const buf = await fs.promises.readFile(canonical);
    if (buf.length > DIFF_PREVIEW_MAX_BYTES) return null;
    if (buf.subarray(0, DIFF_PREVIEW_HEAD_BYTES).includes(0)) return null;
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(buf);
    } catch {
      return null;
    }
    return buf.toString('utf-8');
  } catch {
    return null;
  }
}

/** 审批结果里的 target 是否属于本次需要用户授权后才放行的 canonical（D1 readTracker seed 判定） */
export function isApprovedCanonical(
  approvedCanonicals: readonly string[],
  wsFs: ToolContext['wsFs'],
  targetPath: string,
): boolean {
  let canonical: string;
  try {
    canonical = wsFs.resolveCanonicalPath(targetPath);
  } catch {
    return false;
  }
  const folded = foldForCompare(canonical, process.platform);
  return approvedCanonicals.some((p) => foldForCompare(p, process.platform) === folded);
}

export function isApprovedFileTarget(
  perm: FilePermissionResult,
  wsFs: ToolContext['wsFs'],
  targetPath: string,
): boolean {
  if (!perm.allowed) return false;
  return isApprovedCanonical(perm.approvedCanonicals, wsFs, targetPath);
}

/**
 * 文件工具权限闸（单点；设计 2026-12-26 §11）：
 * 1. 逐 target canonical；任一硬边界或受保护配置祖先 / 根目录命中 → 直接回固定硬边界提示；
 * 2. 工作空间 `.git` 内部非受保护条目（hooks / config 之外）→ 直接回「禁止操作 .git 目录」；
 * 3. 受保护配置 → target 用条目自身 + 条目 match；工作空间内普通路径 → canonical exact；
 *    普通越界 → 最近存在目录 / HOME 第一级归一 subtree（系统根拒绝清单）；多目标去重；
 * 4. 一次 permission:request（description diff 有则带）；deny 回统一文案；
 * 5. allow → 经 effective 桥刷新 extraRootDirs 与 permissionAllows（替换语义）；桥失败退回落
 *    decision.allows（once 仅靠本次 decision.allows 生效）。
 */
export async function ensureFilePermission(
  ctx: ToolContext,
  req: FilePermissionRequest,
): Promise<FilePermissionResult> {
  const home = os.homedir();
  const workspaceDir = ctx.workspaceDir;
  const wsFs = ctx.wsFs;
  const workspaceCanonical = wsFs.resolveCanonicalPath(workspaceDir);
  const workspaceProtectedPaths = safeWorkspaceProtectedPaths(ctx);

  const canonicalTargets: Array<{ original: string; canonical: string }> = [];
  for (const target of req.targets) {
    const canonical = wsFs.resolveCanonicalPath(target.path);
    // 1) 硬边界（H1 / H2 / H4）：不可授权、不调桥
    try {
      const hit = isHardForbiddenPath(canonical, 'write', { home, workspaceDir });
      if (hit !== null) return { allowed: false, message: hardHintFor(hit) };
    } catch {
      // 极端输入解析失败时跳过硬边界（交给后续 / 工具本体）
    }
    // 1b) 受保护配置祖先 / 根目录（~、~/Library、~/.config、~/.config/fish、/）：精确命中即硬拒
    try {
      const ancestor = matchProtectedConfigAncestor(canonical, home);
      if (ancestor !== null) {
        return { allowed: false, message: hardHintFor({ kind: 'system', path: ancestor }) };
      }
    } catch {
      // 解析异常走后续判定
    }
    // 2) 工作空间 .git 内部非受保护条目 → 直接拒、不调桥
    const isInsideGit = foldWithin(path.join(workspaceCanonical, '.git'), canonical);
    if (isInsideGit && matchProtectedConfigEntry(canonical, home, workspaceProtectedPaths) === null) {
      return { allowed: false, message: `禁止操作 .git 目录: ${target.path}` };
    }
    canonicalTargets.push({ original: target.path, canonical });
  }

  // 3) 组装 resource targets（去重保序）；approvedCanonicals 记录需要用户授权才放行的 canonical 目标
  const targets: PermissionPathTarget[] = [];
  const approvedCanonicals: string[] = [];
  const seen = new Set<string>();
  const addTarget = (target: PermissionPathTarget): void => {
    const key = `${foldForCompare(target.canonical, process.platform)}|${target.match}`;
    if (seen.has(key)) return;
    seen.add(key);
    targets.push(target);
  };
  const addApproved = (canonical: string): void => {
    const folded = foldForCompare(canonical, process.platform);
    if (approvedCanonicals.some((p) => foldForCompare(p, process.platform) === folded)) return;
    approvedCanonicals.push(canonical);
  };
  for (const item of canonicalTargets) {
    let protectedMatch: ReturnType<typeof matchProtectedConfigEntry> = null;
    try {
      protectedMatch = matchProtectedConfigEntry(item.canonical, home, workspaceProtectedPaths);
    } catch {
      protectedMatch = null;
    }
    if (protectedMatch !== null) {
      // 受保护配置 forward 命中：用户授权才放行（D1 种子读账本用实际目标 canonical）
      addApproved(item.canonical);
      addTarget({
        display: protectedMatch.canonical,
        canonical: protectedMatch.canonical,
        match: protectedMatch.match,
      });
      continue;
    }
    if (foldWithin(workspaceCanonical, item.canonical)) {
      addTarget({ display: item.canonical, canonical: item.canonical, match: 'exact' });
      continue;
    }
    // 普通越界：按设计 §8.2 取最近存在目录（display 与 canonical 均为所授目标；不再用 HOME 第一级
    // 归并——那会把 ~/.config/Code/settings.json 夸成整个 ~/.config 授权）；最近存在目录本身是受保护
    // 祖先 / 根或系统根拒绝清单 → 无可授权目标（不提案祖先）。
    const dir = nearestExistingDirectory(item.canonical);
    if (isSystemRootDeniedPath(dir)) return { allowed: false, message: NO_APPROVABLE_TARGET_HINT };
    try {
      if (matchProtectedConfigAncestor(dir, home) !== null) {
        return { allowed: false, message: NO_APPROVABLE_TARGET_HINT };
      }
    } catch {
      return { allowed: false, message: NO_APPROVABLE_TARGET_HINT };
    }
    addApproved(item.canonical);
    addTarget({ display: dir, canonical: dir, match: 'subtree' });
  }

  const resource: PermissionResourceView = {
    kind: 'file_write',
    targets,
    ...(req.diff ? { diff: req.diff } : {}),
  };

  let decision: PermissionDecision;
  try {
    decision = await requestPermission(
      {
        requestId: randomUUID(),
        streamSessionId: ctx.streamSessionId,
        workspaceId: ctx.workspaceId,
        toolName: req.toolName,
        resource,
      },
      ctx.abortSignal,
    );
  } catch (error) {
    if (ctx.abortSignal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
      const abortError = new Error(`${req.toolName} 被中断`);
      abortError.name = 'AbortError';
      throw abortError;
    }
    // 桥不可达（非 fork 直跑 / 主进程未接线 / 应答超时）：按拒绝收敛，但用「无响应或不可用」文案，
    // 不冒充用户已拒绝
    return {
      allowed: false,
      message: '权限申请无响应或不可用，已按拒绝处理。请勿原地重试；如确需写入请与用户协商。',
    };
  }
  if (ctx.abortSignal?.aborted) {
    const abortError = new Error(`${req.toolName} 被中断`);
    abortError.name = 'AbortError';
    throw abortError;
  }
  if (decision.kind === 'deny') {
    const formatted = formatPermissionDenied(decision, targets);
    return {
      allowed: false,
      message: formatted ?? hardFallbackMessage(canonicalTargets, home, workspaceDir),
    };
  }

  // 5) allow → 刷新有效授权（替换语义）；桥失败退回落 decision.allows
  const allows: PermissionPathAllow[] = decision.allows;
  try {
    const effective = await requestEffectiveNetwork(ctx.streamSessionId, ctx.workspaceId);
    ctx.wsFs.setExtraRootDirs(effective.extraDirs);
    ctx.wsFs.setPermissionAllows([...(effective.protectedAllowPaths ?? []), ...allows]);
  } catch {
    ctx.wsFs.setPermissionAllows([...allows]);
  }
  return { allowed: true, approvedCanonicals };
}
