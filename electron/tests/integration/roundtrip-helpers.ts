// electron/tests/integration/roundtrip-helpers.ts
//
// 三个 roundtrip 集成夹具（autonomous-leader / cycle-closing / cycle-sync）曾
// 各持一份逐字相同的纯函数助手——D8 收敛到本文件单一来源（差异只是命名的按
// 共享名统一：dispatchedIds → dispatchedAckIds、subOf → subInstOf）。
// 逐字相同但依赖模块级状态、未抽（留在原文件——读各自夹具的模块级事件数组
// 与会话变量，抽到共享文件须参数化，超出逐字收敛的最小改动）：
//   - settleUntil（三份，函数体逐字同——仅 autonomous-leader 版缺一行行内
//     注释）/ dispatchContents（三份）/ systemRows（CC=CS 两份）/ anchorPayload
//     （CC=CS 两份）
// 形似而神不同、未收敛（留在原文件）：
//   - cycle-closing 的 acceptFromWakeRound（已完成 + 待验收两类都验收、兜底轮
//     内联数组——与本文件的「只验收已完成」变体不同）
//   - autonomous-leader 的 taskIdToSub（无 chainIds 参数、按 dispatchContents
//     反查、硬编码 sub1/sub2 两槽——与本文件 subInstOf 的签名与语义都不同）
//   - cycle-closing 的 ChatMsg / RoundScript（函数轮要从 assistant 消息读
//     toolCalls——比本文件的公共三字段形状多一个可选字段）
import type { StreamDelta } from '../../src/main/agent/llm-provider';

/** 单轮消息快照（chatStream messages 的公共形状——安装侧按 {...m} 浅拷贝快照，
 *  防跨轮共享数组断言失真） */
export type ChatMsg = { role: string; toolCallId?: string; content: string };

/** 单轮脚本：静态 delta 序列，或按本轮 messages 动态产出（真实 taskId 驱动） */
export type RoundScript = StreamDelta[] | ((msgs: ChatMsg[]) => StreamDelta[]);

/** 静态终文轮 */
export function textRound(text: string): StreamDelta[] {
  return [
    { type: 'text', content: text } as StreamDelta,
    { type: 'done', finishReason: 'stop' } as StreamDelta,
  ];
}

/** 从派发确认文案解析链 taskId（§6.2「已派出：<taskId>（<名>）」——生产队长的
 *  信息来源，跨模块 ID 契约） */
export function dispatchedAckIds(msgs: ChatMsg[]): string[] {
  const ids: string[] = [];
  for (const m of msgs) {
    if (m.role !== 'tool') continue;
    ids.push(...[...m.content.matchAll(/已派出：(\S+)（/g)].map((x) => x[1]!));
  }
  return ids;
}

/** 从叫起触发语解析已完成链 taskId（§6.7 清单行 `- <taskId>（已完成）：<首行>`） */
export function wakeCompletedIds(msgs: ChatMsg[]): string[] {
  const wakeMsg = [...msgs]
    .reverse()
    .find((m) => m.role === 'user' && m.content.includes('【子 agent 结果已返回】'));
  if (!wakeMsg) return [];
  return [...wakeMsg.content.matchAll(/^- (\S+)（已完成）：/gm)].map((m) => m[1]!);
}

/** 从回执注入 steer 解析已完成链 taskId（§6.8 标签 + 回执行标题「任务链 X（第 N 轮）」） */
export function injectedReceiptIds(msgs: ChatMsg[]): string[] {
  const ids: string[] = [];
  for (const m of msgs) {
    if (m.role !== 'user') continue;
    if (!m.content.includes('[子 agent 已返回]')) continue;
    ids.push(...[...m.content.matchAll(/任务链 (\S+)（第 \d+ 轮）/g)].map((x) => x[1]!));
  }
  return ids;
}

/** 链 id → 子 agent assignment（dispatch 顺序 0→inst-sub1 / 1→inst-sub2 /
 *  2→inst-sub3——task_reply 的 B2 身份校验按「sender 反查 = 链目标」放行） */
export function subInstOf(taskId: string, chainIds: string[]): string {
  const idx = chainIds.indexOf(taskId);
  return `inst-sub${idx + 1}`;
}

/** 函数轮：按叫起触发语逐链 accept_task（两段式第二段——验收归队长） */
export function acceptFromWakeRound(): RoundScript {
  return (msgs) => {
    const ids = wakeCompletedIds(msgs);
    if (ids.length === 0) {
      return textRound('（叫起触发语未见已完成链——兜底终文）');
    }
    return [
      ...ids.map(
        (taskId, i) =>
          ({
            type: 'tool_use',
            toolCall: { id: `c-acc-${i}`, name: 'accept_task', arguments: { taskId } },
          }) as StreamDelta,
      ),
      { type: 'done', finishReason: 'tool_use' } as StreamDelta,
    ];
  };
}
