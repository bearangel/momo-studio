// electron/tests/agent/completed-tool-result.ts
//
// 测试共享夹具：completed 派发的工具结果文本（P4 测试补强②——原四份内联
// 定义去重；第四份随 dispatch-bg.test.ts 在 P4 Task 1 一并删除，现存四个
// 消费方：cycle-dispatch-barrier / cycle-sync-roundtrip / cycle-closing-roundtrip /
// cycle-inject）。
import { replyToToolResult } from '../../src/main/agent/dispatch-wait';

/**
 * completed 派发的工具结果文本：回执正文 + 设计 2026-11-24 §6.2 的系统附注。
 * 附注原文由 dispatch-result-shape.test.ts 锁定；这里只要求「正文逐字，其后恰为
 * 统一附注」——真实回执而非 injected / cycle_ended 标记的判别不受影响。
 * 附注内插真实链 ID——故须传入该链的 taskId。
 */
export const completedToolResult = (taskId: string, body: string): string =>
  body + replyToToolResult({ taskId, status: 'completed', body: '', toolCallsUsed: 0 });
