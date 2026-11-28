// electron/tests/agent/completed-tool-result.ts
//
// 测试共享夹具：completed 派发的工具结果文本（P4 测试补强②——原四份内联
// 定义去重）。派发不等待重建后历史消费方逐个拆除（cycle-dispatch-barrier /
// cycle-closing-roundtrip / cycle-inject 已不再引用；cycle-sync-roundtrip 仅存
// 死导入），现无活消费方——保留待「回执正文 + 系统附注」断言载体复用时校准。
//
// 派发不等待（2026-11-26 §6.2）后 replyToToolResult 退役、completed 不再是
// dispatch 工具结果——本夹具只服务仍以「回执正文 + 系统附注」为断言载体的
// 存量用例（wait_chains 收割 / 注入回注链路）。附注文案单源：
// dispatch-wait.completedSystemNote（wait_chains 的 completed 条目 notes 同源）。
import { completedSystemNote } from '../../src/main/agent/dispatch-wait';

/**
 * completed 派发的工具结果文本：回执正文 + 设计 2026-11-24 §6.2 的系统附注
 * （正文与附注之间空一行——原 replyToToolResult 的拼接形态，随派发不等待
 * 退役后由本夹具保持）。
 * 附注原文由 wait-chains.test.ts 的迁移断言锁定；这里只要求「正文逐字，其后
 * 恰为统一附注」——真实回执而非 injected / cycle_ended 标记的判别不受影响。
 * 附注内插真实链 ID——故须传入该链的 taskId。
 */
export const completedToolResult = (taskId: string, body: string): string =>
  `${body}\n\n${completedSystemNote(taskId)}`;
