// renderer/src/lib/error-message.ts
//
// 错误信息的统一取文（能力面板 / 智能体配置弹窗共用）：IPC 边界抛出的不一定是 Error——
// 字符串 rejection 用 (err as Error).message 会得到 undefined，错误行随之消失。
export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
