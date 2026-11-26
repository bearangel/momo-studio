// renderer/src/components/im/AgentReplyGroup.tsx
//
// 回复组容器（spec 2026-11-26-autonomous-leader-continuous-reply §7.1-§7.4）：
// 同一主 agent 的连续回应行（连同夹在中间的回执行）装进同一个外框——「合为一谈」
// 呈现（用户批准的预览方案二 + 外框描边 + 浅底）。
//
// 本文件随 Task 11 第一个提交先落组运行态类型与判定纯函数；容器组件
// AgentReplyGroup 随第二个提交（外框接线）在本文件实现。
import type { StreamState } from '../../stores/stream.store';

/** 组运行态（§7.4 状态行三态）：streaming 组内有行在输出 / waiting 等子链返回 / ended 已收口 */
export type GroupRunState =
  | { kind: 'streaming' }
  | { kind: 'waiting'; inFlight: number }
  | { kind: 'ended' };

/**
 * 组运行态判定（§7.4 表格化）：组内任一行仍在输出 → streaming；各行都已结束、
 * 未闭合周期仍有在途链 → waiting（inFlight = 在途链条数）；否则 ended。
 * streams 传入组内各 agent 行的 StreamState（回执行不算行；undefined = 无流内容
 * 的静态行——它不构成 streaming，也不阻挡 waiting / ended 判定）。
 */
export function deriveGroupRunState(
  streams: Array<StreamState | undefined>,
  openCycleInFlight: number,
): GroupRunState {
  if (streams.some((s) => s?.status === 'streaming')) return { kind: 'streaming' };
  if (openCycleInFlight > 0) return { kind: 'waiting', inFlight: openCycleInFlight };
  return { kind: 'ended' };
}
