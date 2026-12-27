// electron/src/main/agent/tools/sandbox-write-hint.ts
// 沙箱拒绝提示层（设计 2026-12-26 §6.3 / §6.4）：固定提示文案与分类器薄包装。
// 分类与路径提取的唯一判定点住在 sandbox/permissions/denial-classifier.ts；本模块
// 只保留提示常量与旧导出的委托（detectWriteBlocked / normalizeGrantDirs / isDirCovered），
// 子进程（shell 收尾）、主进程（迟到兜底）与 run_js 通道共用同一份分类结果。
import os from 'node:os';
import {
  classifySandboxDenial,
  hasSandboxDenialOutput,
  normalizeOrdinaryGrantDirs,
  splitProtectedPaths as splitProtectedPathsInClassifier,
} from '../../sandbox/permissions/denial-classifier';
import type { HardForbiddenHit } from '../../sandbox/permissions/types';
import type { SandboxDenial } from '../../sandbox/permissions/denial-classifier';

/** 写拦截等待审批提示（固定文案；放行后自动重试 / 拒绝给出结果 / 反绕过） */
export const WRITE_BLOCKED_HINT =
  '⚠ 工作空间外路径写入被沙箱拦截。系统已弹出授权卡并暂停等待用户处置：用户放行后本命令会自动重试；用户拒绝时你会收到明确的拒绝结果。请勿用临时目录或缓存重定向绕过，也勿在等待期间尝试其他写入路径。';

/** 硬边界提示（凭据目录：读写都不可授权） */
export const HARD_CREDENTIAL_HINT =
  '⚠ 这是凭据目录（如 ~/.ssh、~/.gnupg），沙箱始终禁止读取与写入，也不可通过授权放开。不要换路径、换工具或经别的程序绕过；需要这些信息请直接告诉用户。';

/** 硬边界提示（系统目录 / 受保护配置条目的祖先目录） */
export const HARD_SYSTEM_HINT =
  '⚠ 这是受保护的系统目录或受保护配置条目的祖先目录，沙箱始终禁止写入，也不可通过授权放开。不要换路径、换工具或经别的程序绕过；需要改动请直接告诉用户。';

/** 硬边界提示（工作空间 .momo 项目规则目录整棵子树） */
export const HARD_PROJECT_RULES_HINT =
  '⚠ 项目规则目录（.momo/）不可被 Agent 写入、删除或改名，也不可通过授权放开。项目规则由用户维护；不要换路径、换工具或经别的程序绕过。';

/** 硬边界兜底提示（未知类别） */
export const HARD_GENERIC_HINT =
  '⚠ 这属于不可授权的沙箱硬边界，沙箱始终拒绝该操作，也不可通过授权放开。不要换路径、换工具或经别的程序绕过；需要改动请直接告诉用户。';

/** 写拒绝但无可授权目标（不弹卡，给固定说明） */
export const NO_APPROVABLE_TARGET_HINT =
  '⚠ 沙箱拒绝了这次写入，但未能定位可授权的具体路径（或目标属于不可授权的系统根），不会弹出授权卡。请根据输出调整命令，或与用户协商。';

/** 无会话上下文的可审批写拒绝（run_js 通道：无卡可弹，请与用户协商 / 设置） */
export const NO_SESSION_APPROVAL_HINT =
  '⚠ 沙箱拒绝了这次写入；当前通道没有会话上下文，不会弹出授权卡。请与用户协商，或请用户在设置中调整权限 / 写入范围后再试。';

/** 兼容别名（旧文件工具 / office 通道引用；指向通用硬边界提示） */
export const PROTECTED_WRITE_HINT = HARD_GENERIC_HINT;

/** 硬边界命中类别 → 固定提示文案 */
export function hardHintFor(hit: HardForbiddenHit): string {
  switch (hit.kind) {
    case 'credential':
      return HARD_CREDENTIAL_HINT;
    case 'system':
      return HARD_SYSTEM_HINT;
    case 'project_rules':
      return HARD_PROJECT_RULES_HINT;
    default:
      return HARD_GENERIC_HINT;
  }
}

/**
 * 分类结果 → 结果尾部提示文案：approvable 等待审批提示；hard 对应硬边界固定提示；
 * none 仅在输出确实命中写拒绝签名时给「无目标」固定说明；not-write（D1）与无签名不给提示。
 */
export function hintForDenial(denial: SandboxDenial, signatureMatched = false): string | null {
  switch (denial.kind) {
    case 'approvable':
      return WRITE_BLOCKED_HINT;
    case 'hard-forbidden':
      return hardHintFor(denial.hard);
    case 'none':
      return signatureMatched ? NO_APPROVABLE_TARGET_HINT : null;
    case 'not-write':
      return null;
  }
}

/**
 * 旧导出薄包装（委托 classifier 新语义）：是否检测到写拒绝（可审批 / 硬边界 /
 * 有写拒绝签名但无目标）。非写拒绝（D1）与无签名 → false。
 */
export const detectWriteBlocked = (tag: string, stderr: string, stdout = ''): boolean => {
  if (!hasSandboxDenialOutput(tag, stderr, stdout)) return false;
  const denial = classifySandboxDenial({
    tag,
    command: '',
    stderr,
    stdout,
    cwd: undefined,
    home: os.homedir(),
  });
  if (denial.kind === 'approvable' || denial.kind === 'hard-forbidden') return true;
  return denial.kind === 'none';
};

/** 旧导出薄包装：普通越界归一（委托 classifier 的 normalizeOrdinaryGrantDirs） */
export function normalizeGrantDirs(paths: string[], home: string): string[] {
  return normalizeOrdinaryGrantDirs(paths, home);
}

/** 旧导出薄包装：受保护清单命中判定（委托 classifier 的 splitProtectedPaths） */
export function splitProtectedPaths(
  paths: string[],
  protectedPaths: readonly string[],
): { others: string[]; protectedHit: boolean } {
  return splitProtectedPathsInClassifier(paths, protectedPaths);
}

/**
 * 授权目录覆盖判定（2026-10-15 会话验收 P1-3）：dir 被授权当且仅当精确等于某授权目录，
 * 或是其子路径（与 OS 沙箱 profile 的 subpath 语义对齐）。旧文件工具过渡期仍用。
 */
export function isDirCovered(dir: string, granted: readonly string[]): boolean {
  return granted.some((g) => dir === g || dir.startsWith(g.endsWith('/') ? g : `${g}/`));
}
