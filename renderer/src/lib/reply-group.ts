// renderer/src/lib/reply-group.ts
//
// 回复组分组规则（spec 2026-11-26-autonomous-leader-continuous-reply §7.1）：
// 把一个会话的消息顶层行分成「回复组」与「独立行」——主 agent 的连续回应行
// （含落进来的回执行）归为一组，用户插话、里程碑行等打断分组。这是后续任务
// 渲染「合为一谈」外框的数据基础（呈现方案二，D5）。纯函数，不做任何视觉。
//
// 输入是会话的顶层行（沿用 isTopLevelMessage 的行构造，去掉「回执行剔出对话
// 流」那一条）：
//   - agent 行（agent-* sender）→ 归入当前组（同一 agent）；没有当前组则开新组并记下 agent
//   - 回执行（isReceiptRow：带结构化标记）→ 归入当前组；没有当前组则单独成行
//     （不自己开组，AL-R29：用回执行组件作为单独的行渲染——不套外框、不走
//     今天的通用系统卡）
//   - 其他行（用户消息、里程碑行、其他系统行、周期行）→ 结束当前组、各自成行
//   - 组内行保持原有先后次序（回合行、回执行、滚动承接行交错的原序）
// 交接行（handoff 标记，AL-R23）不是回执行，按「其他行」打断分组（§7.5）。
import type { ImMessage } from '../ipc/types';
import { isReceiptRow } from './receipt-meta';

export type TimelineItem =
  | { kind: 'row'; message: ImMessage }
  | { kind: 'group'; sender: string; messages: ImMessage[] };

/** agent 回应行判定（LocalSender 语义：'owner'=用户 / 'system'=系统行 / 其余 agent-*） */
function isAgentRow(msg: ImMessage): boolean {
  return msg.sender !== 'owner' && msg.sender !== 'system';
}

/** 顶层行 → 回复组与独立行（§7.1 规则，逐行扫描） */
export function groupTimelineRows(rows: readonly ImMessage[]): TimelineItem[] {
  const out: TimelineItem[] = [];
  let current: { sender: string; messages: ImMessage[] } | null = null;
  const closeCurrent = (): void => {
    if (current !== null) {
      out.push({ kind: 'group', sender: current.sender, messages: current.messages });
      current = null;
    }
  };
  for (const msg of rows) {
    if (isReceiptRow(msg)) {
      // 回执行：归入当前组；没有当前组则单独成行（不自己开组）
      if (current !== null) current.messages.push(msg);
      else out.push({ kind: 'row', message: msg });
      continue;
    }
    if (isAgentRow(msg)) {
      // agent 行：同一 agent 归入当前组；不同 agent（或没有当前组）则开新组
      if (current !== null && current.sender === msg.sender) {
        current.messages.push(msg);
      } else {
        closeCurrent();
        current = { sender: msg.sender, messages: [msg] };
      }
      continue;
    }
    // 其他行（用户消息、里程碑行、其他系统行、周期行）：结束当前组、各自成行
    closeCurrent();
    out.push({ kind: 'row', message: msg });
  }
  closeCurrent();
  return out;
}
