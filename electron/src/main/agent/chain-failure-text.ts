// electron/src/main/agent/chain-failure-text.ts
//
// 派发链失败原因文案（2026-11-30 产品裁定 A：派发链 LLM 连接失败 / 配额上限一律
// 「失败并停止」）。llm-provider 的通用失败文案面向主 agent 回合，带一句
// 「本轮未完成，发送「继续」可从断点恢复」——派发链没有「继续该链」的入口，
// 这句话对子 agent 链是误导；落库前剥掉，只保留停止原因本身。

/** 主 agent 回合专用的「继续」补救指引（llm-provider 文案尾部） */
const RESUME_HINT = '。本轮未完成，发送「继续」可从断点恢复';

/**
 * 派发链失败原因：去掉「继续」补救指引。检测同句但保留 details 段
 * （`\n||details||\n` 之后的原始错误证据），只删主句尾部。
 */
export function chainFailureReason(text: string): string {
  return text.replace(RESUME_HINT, '');
}
