// electron/src/main/agent/cycle-guard.ts
//
// 对话周期模型 C2 Task 3：回合结束守卫——主进程判定面（spec §6 闭合不变量 /
// §6.3 三次拦截上限 / §6.4 三态终局）。
//
// 职责四件（全部主进程侧——子进程无 registry / 任务行，判定只能在这里）：
//   1. 未决判定 listUndecidedCycleChains：按锚点链集逐链裁决 spec §6.4 三态——
//      已登记问题包（escalated）= 合法终态；registry in_flight（含 needs_input
//      裁决等待）= 未决；链已 settle 而任务停在 submitted = 未决（两段式第二段
//      未验收）；accepted / rejected / cancelled / failed = 已表态
//   2. 拦截计数（(sessionId, cycleNo) 键控，连续拦截 3 次仍不过 → 升级闭合；
//      周期闭合经 endCycle 统一重置）
//   3. 问题包登记表（内存态，keyed by taskId）：升级闭合时全部未决链登记
//      escalated；周期内队长主动升级（5.3 决议 A：值得问用户的攒到周期末）
//      复用同一登记面——登记即「周期视角合法终态」（waiting_user）
//   4. 续跑指令文案 buildGuardInstruction（拦截事件随 guard 响应下发子进程，
//      立即进入回合上下文——不走用户注入 8s 防抖通道，Review Focus ⑤）
//
// 协议（报告备查）：子进程在回合终局前发 cycle-guard-query 内部事件（携带
// cycle-context 下发的链集快照），同步等待（waitForTaskReply 同款范式）
// cycle-guard-response child IPC 携带裁决（allow / intercept+指令 / escalated）。
// 链集以锚点行 taskIds 为权威，查询载荷快照仅作双源对账漂移告警。
import { getTask } from '../storage/tasks/repo';
import { logger } from '../logger';
import { dispatchRegistry } from './dispatch-registry';
import { cycleTaskIds } from './cycle-state';

/** 守卫连续拦截上限（spec §6.3 / §7：3 次拦截仍不过 → 放行为升级闭合） */
export const GUARD_INTERCEPT_LIMIT = 3;

/** 未决链的周期视角状态（spec §6.4 禁止状态的补集——三态之外的过渡态） */
export type UndecidedChainState = 'in_flight' | 'waiting_leader' | 'waiting_user' | 'submitted';

/** 未决链条目（拦截指令逐链列出） */
export interface UndecidedChain {
  taskId: string;
  state: UndecidedChainState;
}

/**
 * 逐链裁决周期链群的未决面（spec §6.1/§6.4）。判定序（先命中先判）：
 *   1. 问题包登记表命中且**周期号一致** → 已表态（escalated = 周期视角合法
 *      终态）——T3 minor 修正：登记按 taskId 全局去重，跨周期残留（链在旧
 *      周期升级、followup 重派进新周期）不算本周期已表态，否则新周期的
 *      未决链被旧登记误放行
 *   2. registry in_flight → 未决（needs_input outcome = 等待队长裁决；
 *      其余 = 执行中未终局）
 *   3. registry done/cancelled → 看任务行：submitted = 未决（两段式第二段
 *      未验收）；waiting_human = 未决（等待人工但未登记问题包——含 5.3 的
 *      waiting_leader 语义）；其余（completed=accepted / assigned=rejected
 *      返工 / failed / cancelled）= 已表态
 *   4. 链行缺失（账本投影缺口）→ 已表态 + warn（簿记缺口不楔死周期，
 *      兜底 sweeper 仍在）——与 hasOpenCycle「宁少周期不可断会话」同纪律
 */
export function listUndecidedCycleChains(sessionId: string, cycleNo: number): UndecidedChain[] {
  const undecided: UndecidedChain[] = [];
  for (const taskId of cycleTaskIds(sessionId, cycleNo)) {
    const escalated = escalationRegistry.get(taskId);
    if (escalated !== undefined && escalated.cycleNo === cycleNo) continue;
    const chain = dispatchRegistry.get(taskId);
    if (chain && chain.status === 'in_flight') {
      undecided.push({
        taskId,
        state: chain.outcome === 'needs_input' ? 'waiting_leader' : 'in_flight',
      });
      continue;
    }
    const task = getTask(taskId);
    if (!task) {
      logger.warn('守卫未决判定：链任务行缺失，按已表态处理（账本投影缺口）', {
        sessionId,
        cycleNo,
        taskId,
      });
      continue;
    }
    if (task.status === 'submitted') {
      undecided.push({ taskId, state: 'submitted' });
    } else if (task.status === 'waiting_human') {
      // 未登记问题包的等待人工——spec §6.2 的 waiting_leader / waiting_user
      // 未登记两类共用此任务态，对守卫同为未决（登记面在第 1 步已分流）
      undecided.push({ taskId, state: 'waiting_user' });
    }
  }
  return undecided;
}

// === 拦截计数（(sessionId, cycleNo) 键控——周期闭合重置） ===

const guardInterceptCounts = new Map<string, number>();

function countKey(sessionId: string, cycleNo: number): string {
  return `${sessionId}#${cycleNo}`;
}

/** 登记一次拦截，返回登记后的连续拦截次数 */
export function noteGuardIntercept(sessionId: string, cycleNo: number): number {
  const key = countKey(sessionId, cycleNo);
  const next = (guardInterceptCounts.get(key) ?? 0) + 1;
  guardInterceptCounts.set(key, next);
  return next;
}

/** 当前连续拦截次数（测试与日志可观测面） */
export function guardInterceptCount(sessionId: string, cycleNo: number): number {
  return guardInterceptCounts.get(countKey(sessionId, cycleNo)) ?? 0;
}

/** 周期闭合（endCycle 任一 reason）统一重置该会话全部计数 */
export function resetGuardCountersForSession(sessionId: string): void {
  for (const key of guardInterceptCounts.keys()) {
    if (key.startsWith(`${sessionId}#`)) guardInterceptCounts.delete(key);
  }
}

// === 问题包登记表（内存态 keyed by taskId——C2 Task 3 交付判定面；卡片聚合归 Task 4） ===

/**
 * 登记条目：source=guard（升级闭合强制登记）/ leader（队长周期内主动升级）/
 * close（endCycle user/timeout 中止时未决链收口登记——Task 4）
 */
export interface CycleEscalationEntry {
  sessionId: string;
  cycleNo: number;
  source: 'guard' | 'leader' | 'close';
  note: string;
  at: number;
}

const escalationRegistry = new Map<string, CycleEscalationEntry>();

/**
 * 登记问题包（幂等——重复登记保留首条）。登记即「周期视角合法终态」
 * （spec §6.4：escalated 链的 waiting_user 合法）。
 */
export function registerCycleEscalation(taskId: string, entry: Omit<CycleEscalationEntry, 'at'>): void {
  if (escalationRegistry.has(taskId)) return;
  escalationRegistry.set(taskId, { ...entry, at: Date.now() });
}

/** 批量登记（升级闭合路径）——返回本次新登记的 taskId 清单 */
export function registerCycleEscalations(
  sessionId: string,
  cycleNo: number,
  taskIds: string[],
  note: string,
  source: 'guard' | 'close' = 'guard',
): string[] {
  const registered: string[] = [];
  for (const taskId of taskIds) {
    if (escalationRegistry.has(taskId)) continue;
    registerCycleEscalation(taskId, { sessionId, cycleNo, source, note });
    registered.push(taskId);
  }
  return registered;
}

/** 链是否已登记问题包（跨周期口径——仅测试可观测面；未决判定见 listUndecidedCycleChains 第 1 步的周期号匹配） */
export function isChainEscalated(taskId: string): boolean {
  return escalationRegistry.has(taskId);
}

/** 会话（可限周期）维度的登记清单（测试与 Task 4 汇总卡消费） */
export function listCycleEscalations(
  sessionId: string,
  cycleNo?: number,
): Array<{ taskId: string } & CycleEscalationEntry> {
  const out: Array<{ taskId: string } & CycleEscalationEntry> = [];
  for (const [taskId, e] of escalationRegistry) {
    if (e.sessionId !== sessionId) continue;
    if (cycleNo !== undefined && e.cycleNo !== cycleNo) continue;
    out.push({ taskId, ...e });
  }
  return out;
}

/** 未决状态的人话标签（拦截指令逐链呈现——LLM 可据此选择处置动作） */
const STATE_LABEL: Record<UndecidedChainState, string> = {
  in_flight: '执行中未终局——可 wait_chains 恢复等待或确认中断',
  waiting_leader: '等待你的裁决（needs_input）——拍板后 followup 下达',
  waiting_user: '等待人工决定且未登记问题包',
  submitted: '已提交待验收',
};

/**
 * 续跑指令文案（spec §6.2 原文口径）：随 guard 拦截响应下发，子进程立即
 * 注入回合上下文（不排队——与用户注入通道隔离）。
 */
export function buildGuardInstruction(undecided: UndecidedChain[]): string {
  const lines = undecided.map((c) => `- ${c.taskId}（${STATE_LABEL[c.state]}）`);
  return (
    `【回合结束守卫】以下 ${undecided.length} 条链未给出验收结论，本回合不能就此结束：\n` +
    `${lines.join('\n')}\n` +
    '请逐链 accept_task / reject_task 给出验收结论；确需用户决定的，调 request_human 登记问题包升级处理后另行收尾。完成全部表态后再输出最终回复。'
  );
}

/** 测试隔离：清空计数与登记表（与 __resetCycleStateForTest 同批调用） */
export function __resetCycleGuardForTest(): void {
  guardInterceptCounts.clear();
  escalationRegistry.clear();
}
