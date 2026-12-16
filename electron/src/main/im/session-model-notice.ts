// electron/src/main/im/session-model-notice.ts
//
// 会话模型提示行（spec docs/specs/2026-12-15-member-session-model-override-design.md
// §7.2 / §9.7 / §12）：切换会话临时模型、恢复默认时，各往消息流落一条系统行，走现有的
// SystemEventCard 渲染。
//
// 两半：
//   - 文案：纯函数（formatModelSwitchNotice / formatModelRestoreNotice），不触库、不推送。
//     §9.7 的三种句式——
//       切换，来源模型相同：「本会话模型：glm-4.7 → gpt-5.2（Momo、Coder）」
//       切换，来源模型不同：「本会话模型：Momo glm-4.7 → gpt-5.2；Coder deepseek-chat → gpt-5.2」
//       恢复默认：          「本会话模型已恢复默认（Momo、Coder）」
//     §9.7 没写到的两种输入的取法（纯函数单测逐字锁）：
//       - 目标模型不同（成员各自切到不同模型）→ 即使来源相同也逐成员写：括号句式只表示「都切到同一个模型」
//       - 有成员原先没有模型（from 为 null）→ 逐成员句式里写「未配置」，不输出 null 字样
//   - 落库与推送：insertModelNotice 只写库（可以放在调用方的事务里，与临时模型的行同成同败）；
//     pushModelNotice 在事务提交后推送。两步分开是给「单事务」让路——推送不能回滚，
//     所以只对已经提交的行推。落库字段与 agent-runner 的 insertInterruptMilestone 同范式
//    （sender='system' + eventType='m.room.message'）。
//
// 两个调用方：im/session-ops 的 setSessionModelOverride（切换 / 恢复默认）与
// agent/provider-crud 的 deleteProvider（删供应商时自动清除会话临时模型）。
// 后者在解析链 agent/member-model 的静态闭包里，只能动态 import 本模块。

import { insertMessage, type MessageRow } from '../storage/messages/repo';
import { pushSessionMessage } from '../agent/stream-relay';

/** 一次切换：某成员从 `from`（null = 原先没有模型）换到 `to` */
export interface ModelSwitchChange {
  name: string;
  from: string | null;
  to: string;
}

/**
 * 切换提示。空清单返回空串（没有切换就不该有提示行——调用方据此不落行）。
 * 括号句式的条件：来源模型全都相同（且没有「原先没有模型」的成员）、目标模型全都相同；
 * 否则逐成员写。
 */
export function formatModelSwitchNotice(changes: ReadonlyArray<ModelSwitchChange>): string {
  if (changes.length === 0) return '';
  const first = changes[0]!;
  const sameFrom = changes.every((c) => c.from !== null && c.from === first.from);
  const sameTo = changes.every((c) => c.to === first.to);
  if (sameFrom && sameTo) {
    return `本会话模型：${first.from} → ${first.to}（${changes.map((c) => c.name).join('、')}）`;
  }
  const parts = changes.map((c) => `${c.name} ${c.from ?? '未配置'} → ${c.to}`);
  return `本会话模型：${parts.join('；')}`;
}

/** 恢复默认提示。空清单返回空串（调用方据此不落行）。 */
export function formatModelRestoreNotice(names: ReadonlyArray<string>): string {
  if (names.length === 0) return '';
  return `本会话模型已恢复默认（${names.join('、')}）`;
}

/**
 * 往会话消息流落一条模型提示行（系统行）。只写库不推送——放进调用方的事务里，
 * 与它描述的那次变更同成同败；推送由调用方在提交后经 pushModelNotice 做。
 */
export function insertModelNotice(sessionId: string, body: string): MessageRow {
  return insertMessage({ sessionId, sender: 'system', eventType: 'm.room.message', body });
}

/** 把已提交的提示行实时推给 renderer（'session:message'，与回执行 / 里程碑行同一契约） */
export function pushModelNotice(row: MessageRow): void {
  pushSessionMessage(row);
}
