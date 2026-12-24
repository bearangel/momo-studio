// electron/src/main/sandbox/open-external-protocol.ts
//
// 沙箱「打开外部应用」同意的协议叶子（2026-12-24 设计 §5.4 / §5.5）：
// 通道名、消息类型、等待与文本上限、结果联合类型与两个文本规范化函数。
// 零依赖叶子——主进程（sandbox/open-external.ts）、子进程桥（agent/tools/open-external-bridge.ts）、
// 申请工具与界面共用同一份契约；不得 import electron 或任何主进程模块（子进程可达）。

export const REQUEST_OPEN_EXTERNAL_TOOL_NAME = 'request_open_external';

/** 子进程 → 主进程：申请打开外部应用 */
export const OPEN_EXTERNAL_REQUEST_TYPE = 'open-external:request';
/** 主进程 → 子进程：申请结果（按 requestId 配对） */
export const OPEN_EXTERNAL_RESULT_TYPE = 'open-external:result';

/** 主进程 → 界面：推送申请卡 */
export const OPEN_EXTERNAL_CARD_CHANNEL = 'open-external:card';
/** 主进程 → 界面：申请已结算（撤回卡片；终审修复波 I1——全部结算路径统一广播） */
export const OPEN_EXTERNAL_SETTLED_CHANNEL = 'open-external:settled';
/** 界面 → 主进程：提交卡片裁决（ipc invoke 通道） */
export const OPEN_EXTERNAL_REPLY_INVOKE = 'open-external:reply';

/** 主进程等待用户答复的上限：10 分钟未处置按拒绝处理（设计 §5.4 第 5 步） */
export const OPEN_EXTERNAL_WAIT_MS = 600_000;
/** target 最大码点数 */
export const OPEN_TARGET_MAX = 200;
/** reason 最大码点数 */
export const OPEN_REASON_MAX = 300;

/** 卡片三个按钮的取值：拒绝 / 本会话允许 / 永久允许 */
export type OpenExternalChoice = 'deny' | 'session' | 'always';

/**
 * 合法的失败原因集合（M5 单点真相源——零依赖叶子，子进程桥与主进程共用；
 * 与 OpenExternalOutcome 的失败分支一一对应）。
 */
export const OPEN_EXTERNAL_FAILURE_REASONS = [
  'denied',
  'timeout',
  'no-window',
  'runtime-exit',
  'superseded',
  'readonly',
  'session-gone',
  'bad-request',
] as const;

export type OpenExternalFailureReason = (typeof OPEN_EXTERNAL_FAILURE_REASONS)[number];

/** 判定一个值是否为合法的失败原因（子进程桥消费主进程应答时用） */
export function isOpenExternalFailureReason(value: unknown): value is OpenExternalFailureReason {
  return (
    typeof value === 'string' &&
    (OPEN_EXTERNAL_FAILURE_REASONS as readonly string[]).includes(value)
  );
}

export type OpenExternalOutcome =
  | { ok: true; kind: 'allowed'; scope: 'session' | 'always'; already: boolean }
  | { ok: true; kind: 'not-applicable' }
  | { ok: false; reason: OpenExternalFailureReason; message: string };

/** 主进程推送给界面的申请卡载荷（设计 §5.5） */
export interface OpenExternalCardPayload {
  requestId: string;
  agentName: string;
  sessionTitle: string | null;
  target: string;
  reason?: string;
  canSession: boolean;
  expiresAt: number;
}

/** 主进程推送给界面的结算撤回载荷（终审修复波 I1）：结算后把卡片从界面队列撤下 */
export interface OpenExternalSettledPayload {
  requestId: string;
}

/**
 * target 规范化（控制者裁定）：非字符串 / trim 后为空 / 码点数超过 200 → null（非法）；
 * 否则返回 trim 后的字符串。码点口径按 Array.from（代理对算一个码点）。
 */
export function normalizeOpenTarget(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  if (Array.from(trimmed).length > OPEN_TARGET_MAX) return null;
  return trimmed;
}

/**
 * reason 规范化（控制者裁定）：null / undefined / trim 后为空 → undefined（未提供）；
 * 非字符串或 trim 后码点数超过 300 → null（非法）；否则返回 trim 后的字符串。
 */
export function normalizeOpenReason(raw: unknown): string | null | undefined {
  if (raw === null || raw === undefined) return undefined;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed === '') return undefined;
  if (Array.from(trimmed).length > OPEN_REASON_MAX) return null;
  return trimmed;
}
