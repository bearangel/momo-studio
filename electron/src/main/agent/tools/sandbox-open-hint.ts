// electron/src/main/agent/tools/sandbox-open-hint.ts
// 打开外部应用未获同意的提示判定（2026-12-24 设计 §5.7 / 附录 A 的 Task 1 定稿）：
// 未获同意、且命令输出命中系统拒绝签名时，在命令结果末尾追加固定提示。
// 叶子模块：零依赖（不 import 任何业务模块，也不 import electron）——子进程三处收尾
//（bash 前台 / 显式后台握手 / run_js）与后台命令读取都可直接复用；不做 I/O、不读设置。
//
// 「是否已允许」只看 tag 后缀 /open（sandbox/index.ts 在允许且落 seatbelt 时追加，
// bwrap / plain / unsandboxed 与未允许时都不追加）；「是否沙箱化」只看 seatbelt/ 前缀
//（bwrap 不消费打开外部应用，win32 没有 OS 沙箱）。

/** 打开外部应用未获同意时的固定提示（bash 与后台读取通道；有申请入口） */
export const OPEN_EXTERNAL_HINT =
  '打开外部应用需要用户同意（当前未同意）：请调用 request_open_external 申请，或请用户在 设置 › 安全沙箱 中开启。';

/** run_js 通道的变体：没有申请入口，只指向设置 */
export const OPEN_EXTERNAL_HINT_RUN_JS =
  '打开外部应用需要用户同意：请用户在 设置 › 安全沙箱 里开启「始终允许」。';

/**
 * 系统拒绝签名（Task 1 探针结论，2026-12-24；每条不含路径与 pid）。
 * 清单只增不减：探针发现多余可以删，实测新增必需片段就补进来。
 */
export const OPEN_DENIED_SIGNATURES: readonly string[] = [
  'kLSNoExecutableErr',
  'cannot be opened for an unexpected reason',
  'could not be launched because it is corrupt',
  'kLSExecutableIncorrectFormat',
  'No application knows how to open URL',
  'LSCopyApplicationURLsForBundleIdentifier() failed',
];

/** 已获同意（tag 以 /open 结尾）——seatbelt/net-on/open、seatbelt/net-on/fdw/open、seatbelt/net-off/open */
export function isOpenAllowedTag(tag: string): boolean {
  return tag.endsWith('/open');
}

/** 文本是否命中系统拒绝签名（空串不命中） */
export function hitsOpenDeniedSignature(text: string): boolean {
  return OPEN_DENIED_SIGNATURES.some((sig) => text.includes(sig));
}

/**
 * 未获同意 + 命中签名时的提示；其余情况（已允许、未命中、非 seatbelt tag）返回 null。
 * errText / outText 两段合并扫描（与写拦截签名同一口径——输出可能只在其中一段）。
 * variant：bash（含后台读取）/ run_js（只指向设置的变体）。
 */
export function openHintFor(
  tag: string,
  errText: string,
  outText: string,
  variant: 'bash' | 'run_js',
): string | null {
  if (!tag.startsWith('seatbelt/')) return null;
  if (isOpenAllowedTag(tag)) return null;
  if (!hitsOpenDeniedSignature(`${errText}\n${outText}`)) return null;
  return variant === 'run_js' ? OPEN_EXTERNAL_HINT_RUN_JS : OPEN_EXTERNAL_HINT;
}
