// electron/src/main/sandbox/open-state.ts
//
// 沙箱「打开外部应用」有效态单点判定（2026-12-24 设计 §5.1；终审修复波 M3）：
// 允许 = 全局 openExternalPolicy === 'always' ∪ 该聊天会话已获会话授权（open-grant）。
// 零业务依赖叶子：只 import settings 与 open-grant——network-trust.ts（effective 桥）
// 与 open-external.ts（答复落地前重读）共用同一判定。刻意不放请求模块，避免
// network-trust → open-external 的依赖倒挂与导入环。
import { getSandboxSettings } from './settings';
import { isSessionOpenGranted } from './open-grant';

/**
 * 该聊天会话当前是否已允许打开外部应用。
 * sessionId 为 null（会话解析失败 / 无会话上下文）时只看全局策略。
 * 读库失败不在这里吞：调用方按各自的失败语义处理（network-trust 外层 try 回 ok:false，
 * open-external 按来源 warn 后按未授权兜底）。
 */
export function isOpenExternalAllowed(sessionId: string | null): boolean {
  if (getSandboxSettings().openExternalPolicy === 'always') return true;
  return isSessionOpenGranted(sessionId);
}
