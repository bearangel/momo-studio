// electron/tests/agent/receipt-delivery.test.ts
//
// 投递队列与攒齐再叫的判定面（设计 2026-11-26-autonomous-leader-continuous-reply
// §6.4 投递队列 / §6.5 在途链与例外 / §6.7 叫起正文 / INV-2 / INV-3 / INV-6）：
//   ① decideDelivery 判定表（周期闭合丢弃 / 忙则注入 / 例外立即叫起 /
//      空闲有在途暂存 / 在途归零一次叫起）
//   ② classifyReceipt：完成是普通，其余与追问轮是例外（D10 / §6.5）
//   ③ 叫起正文：清单式、只列首行、带仍在执行的链（§6.7——反目标「不双送」）
//   ④ ReceiptDelivery 类级流程（假端口：记录 inject / wake 调用、可控的
//      isCycleOpen / inFlightCount / isLeaderBusy）——同键去重、攒齐、例外
//      直投、挂起、未确认重投、clear、AL-R16 三元组身份、B18 闭合后迟到
//      登记、B20 迟到登记须该键仍在处理集内
//
// AL-R16（控制方裁定）：回执的身份是 (taskId, round, status) 三元组——同链同轮
// 先 needs_input 后 cancelled 的两次落定都要投递；已读确认仍按 (taskId, round)
// 匹配（Task 4 线协议契约不变）。
import { describe, it, expect } from 'vitest';
import {
  classifyReceipt,
  decideDelivery,
  buildBatchWakeBody,
  buildExceptionWakeBody,
  buildReminderBody,
  ReceiptDelivery,
  receiptIdentity,
  type ReceiptItem,
  type ReceiptDeliveryPorts,
  type AwaitingItem,
} from '../../src/main/agent/receipt-delivery';
import { parseHandoffMeta } from '../../src/main/agent/receipt-meta';

/** 任务书 mk 助手：kind 为 exception 时状态取 failed（逐字语义） */
function mk(taskId: string, kind: 'normal' | 'exception', body = '做完了', round = 1): ReceiptItem {
  const status = kind === 'exception' ? 'failed' : 'completed';
  return {
    key: receiptIdentity(taskId, round, status),
    sessionId: 'sess-1',
    pmAssignmentId: 'pm-1',
    taskId,
    round,
    status,
    body,
    kind,
    toolCallsUsed: 0,
  };
}

describe('decideDelivery 表', () => {
  it('任务书判定表逐条', () => {
    const item = mk('t-1', 'normal');
    expect(decideDelivery({ cycleOpen: false, leaderBusy: false, item, held: [], inFlightCount: 0 })).toEqual({ kind: 'drop' });
    expect(decideDelivery({ cycleOpen: true, leaderBusy: true, item, held: [], inFlightCount: 0 })).toEqual({ kind: 'inject', item });
    expect(decideDelivery({ cycleOpen: true, leaderBusy: false, item: mk('t-2', 'exception'), held: [item], inFlightCount: 1 }))
      .toEqual({ kind: 'wake', items: [item, mk('t-2', 'exception')], variant: 'exception' });
    expect(decideDelivery({ cycleOpen: true, leaderBusy: false, item, held: [], inFlightCount: 1 })).toEqual({ kind: 'hold' });
    expect(decideDelivery({ cycleOpen: true, leaderBusy: false, item: mk('t-3', 'normal'), held: [item], inFlightCount: 0 }))
      .toEqual({ kind: 'wake', items: [item, mk('t-3', 'normal')], variant: 'batch' });
  });
});

it('classifyReceipt：完成是普通，其余与追问轮是例外', () => {
  expect(classifyReceipt('completed', { isFollowupRound: false })).toBe('normal');
  expect(classifyReceipt('completed', { isFollowupRound: true })).toBe('exception');
  expect(classifyReceipt('failed', { isFollowupRound: false })).toBe('exception');
  expect(classifyReceipt('needs_input', { isFollowupRound: false })).toBe('exception');
  expect(classifyReceipt('cancelled', { isFollowupRound: false })).toBe('exception');
});

it('批次叫起正文：每条一行，带仍在执行的链，不重复回执正文', () => {
  const item = mk('t-1', 'normal', '做完了\n细节：改了三个文件');
  const body = buildBatchWakeBody([item], [], ['t-2']);
  expect(body).toContain('【子 agent 结果已返回】');
  expect(body).toContain('- t-1（已完成）：做完了');
  expect(body).toContain('仍在执行，结果到了会再通知你：t-2');
  expect(body).toContain('完整回执见上方回执行与运行面板。请继续处理。');
  expect(body).not.toContain('细节：改了三个文件');   // 只列首行，不重复正文
});

it('例外叫起正文：暂存条目一并列出，待处理链各列一行，结尾同一', () => {
  const exceptionItem = mk('t-2', 'exception', '失败了\n原因：编译不过');
  const heldNormal = mk('t-1', 'normal');
  const awaiting: AwaitingItem[] = [
    { taskId: 't-7', state: 'waiting_leader' },
    { taskId: 't-8', state: 'waiting_leader' },
  ];
  const body = buildExceptionWakeBody(exceptionItem, [heldNormal], awaiting, ['t-9']);
  expect(body).toContain('【子 agent 结果已返回】');
  // 条目行：暂存的在前、触发的例外在后（与 decideDelivery 的 items 序一致）
  const lines = body.split('\n');
  expect(lines.indexOf(lines.find((l) => l.startsWith('- t-1（已完成）'))!)).toBeLessThan(
    lines.indexOf(lines.find((l) => l.startsWith('- t-2（失败）'))!),
  );
  expect(body).toContain('- t-1（已完成）：做完了');
  expect(body).toContain('- t-2（失败）：失败了');
  expect(body).not.toContain('原因：编译不过');   // 只列首行
  // 等它处理的链各列一行（§6.7：<taskId>：待你裁决——收尾文案收口后叫起
  // 清单只剩 waiting_leader 一种载体，awaitingLeaderChains 单点锁见
  // cycle-closing-guard）
  expect(body).toContain('- t-7：待你裁决');
  expect(body).toContain('- t-8：待你裁决');
  expect(body).toContain('仍在执行，结果到了会再通知你：t-9');
  expect(body).toContain('完整回执见上方回执行与运行面板。请继续处理。');
});

it('收尾提醒与叫起清单只有「待你裁决」「等用户答复」两种行（文案收口——待验收行已退役）', () => {
  // 提醒清单（buildReminderBody）两态逐字：waiting_leader 待你裁决 /
  // waiting_user 等用户答复，未登记问题包；「待验收」不再出现
  expect(
    buildReminderBody([
      { taskId: 'T-a', state: 'waiting_leader' },
      { taskId: 'T-b', state: 'waiting_user' },
    ]),
  ).toBe(
    '【以下事项还在等你处理】\n- T-a：待你裁决\n- T-b：等用户答复，未登记问题包\n' +
      '请处理后再结束；确实需要用户先决定的，说明后结束，系统会把这些事项转给用户。',
  );
  expect(buildReminderBody([{ taskId: 'T-a', state: 'waiting_leader' }])).not.toContain('待验收');
});

it('历史兼容：parseHandoffMeta 仍接受 state=submitted（旧会话交接行读侧）', () => {
  // 写侧 buildHandoffMeta 已收窄为两态（receipt-meta 单点），读侧解析对历史
  // 落库行的 submitted 保持接受——「历史数据只读不改」
  expect(parseHandoffMeta('{"kind":"handoff","taskId":"T-1","state":"submitted"}')).toEqual({
    kind: 'handoff',
    taskId: 'T-1',
    state: 'submitted',
  });
});

it('receiptIdentity：三元组身份——同链同轮不同状态是不同回执', () => {
  expect(receiptIdentity('t-1', 1, 'completed')).toBe('t-1#1#completed');
  expect(receiptIdentity('t-1', 1, 'needs_input')).not.toBe(receiptIdentity('t-1', 1, 'cancelled'));
  expect(receiptIdentity('t-1', 2, 'completed')).not.toBe(receiptIdentity('t-1', 1, 'completed'));
});

/** AL-R20 用例助手：cancelled 回执（用户止损——正文首行是「…可用 dispatch_followup 续作」形态） */
function mkCancelled(taskId: string): ReceiptItem {
  return {
    key: receiptIdentity(taskId, 1, 'cancelled'),
    sessionId: 'sess-1',
    pmAssignmentId: 'pm-1',
    taskId,
    round: 1,
    status: 'cancelled',
    body: '用户已主动停止子 agent 运行 · 已产出文件变更 3 处 · 工具调用 5 次（截至停止）。产出已落盘，可用 dispatch_followup(t-x) 续作。',
    kind: 'exception',
    toolCallsUsed: 5,
  };
}

// AL-R20（控制方裁定）：cancelled 回执的正文首行是「…可用 dispatch_followup(t-x) 续作」——
// 照抄进叫起触发语会引导主 agent 去追问一条被用户停掉的链（真实行为风险）。
// 该行改用固定指示，「不要重新派发」不再只活在回执行的尾注里。

it('AL-R20：批次叫起正文里 cancelled 回执的清单行用固定指示，不取正文首行', () => {
  const body = buildBatchWakeBody([mkCancelled('t-x')], [], []);
  expect(body).toContain('- t-x（已中断）：不要重新派发这条链，等用户指示后再处理。');
  expect(body).not.toContain('可用 dispatch_followup');
});

it('AL-R20：例外叫起正文里 cancelled 回执的清单行同样用固定指示', () => {
  const body = buildExceptionWakeBody(mkCancelled('t-y'), [], [], []);
  expect(body).toContain('- t-y（已中断）：不要重新派发这条链，等用户指示后再处理。');
  expect(body).not.toContain('可用 dispatch_followup');
});

// B6（13-D1b）：清单行的正文段优先用生成侧给定的 listLine（needs_input = 裁决
// 标题——内层正文首行是「【需裁决】任务链…」标题，直接取它会把任务号与
// 「裁决」各写两遍）；缺省回落第一个非空行并修剪；修剪后仍为空用兜底句。

it('B6：清单行用 listLine（needs_input 不重复裁决标题）；缺省回落第一个非空行并修剪', () => {
  // needs_input：生成侧给定的清单句 = 裁决标题——内层正文首行是双重标题形态
  const adj: ReceiptItem = {
    ...mk('t-adj', 'exception'),
    status: 'needs_input',
    key: receiptIdentity('t-adj', 1, 'needs_input'),
    body: '【需裁决】任务链 t-adj（第 1 轮）：二选一\n--- 裁决问题 ---\n请拍板',
    listLine: '二选一',
  };
  const body = buildBatchWakeBody([adj], [], []);
  // 逐字断言整行（清单行冒号后直接是裁决标题）
  expect(body.split('\n')).toContain('- t-adj（待你裁决）：二选一');
  expect(body).not.toContain('【需裁决】任务链');
  // 缺省回落：首行是空行 → 取第一个非空行并修剪首尾空白
  const fallback = mk('t-1', 'normal', '\n  \n  做完了  \n细节：改了三个文件');
  expect(buildBatchWakeBody([fallback], [], []).split('\n')).toContain('- t-1（已完成）：做完了');
});

it('B6：正文修剪后为空 → 清单行用兜底句，冒号不再悬空', () => {
  const empty = mk('t-e', 'normal', '\n  \n');
  expect(buildBatchWakeBody([empty], [], []).split('\n')).toContain('- t-e（已完成）：（无正文）');
});

it('B6 回归：failed / cancelled 的清单行不随 listLine 消费改造而变', () => {
  // failed：缺省回落取第一个非空行——既有形态「- t-2（失败）：失败了」逐字不变
  const failed = mk('t-2', 'exception', '失败了\n原因：编译不过');
  expect(buildBatchWakeBody([failed], [], []).split('\n')).toContain('- t-2（失败）：失败了');
  // cancelled：固定指示优先（AL-R20 既有逐字锁的同款形态，此处随 B6 再钉一次）
  expect(buildBatchWakeBody([mkCancelled('t-x')], [], []).split('\n')).toContain(
    '- t-x（已中断）：不要重新派发这条链，等用户指示后再处理。',
  );
});

it('修复环 1 Minor：cancelled 未落库时固定指示后附全文（尾行「正文已附」有载体）', () => {
  // cancelled + rowPersisted=false：固定指示在前（AL-R20「不得重派」语义不被
  // 覆盖）、全文随后整体缩进两格——上一版清单行只有固定指示，B2 尾行说
  // 「正文已附」而正文没有载体
  const item: ReceiptItem = {
    ...mkCancelled('t-cx'),
    rowPersisted: false,
    fullBody:
      '【dispatch 回执自动送达】任务链 t-cx（第 1 轮）已被用户停止（工具调用 5 次）。\n不要重新派发这条链，等用户指示后再处理。',
  };
  const body = buildBatchWakeBody([item], [], []);
  // 固定指示行逐字（形态不变）
  expect(body.split('\n')).toContain('- t-cx（已中断）：不要重新派发这条链，等用户指示后再处理。');
  // 全文随后（整体缩进两格——不被读成同批另一个条目）
  expect(body).toContain(
    '\n  【dispatch 回执自动送达】任务链 t-cx（第 1 轮）已被用户停止（工具调用 5 次）。',
  );
  expect(body).toContain('\n  不要重新派发这条链，等用户指示后再处理。');
});

it('修复环 1 Minor：firstNonEmptyLine 跳过分隔线与代码围栏；listLine 空白先回落正文第一个非空行', () => {
  // --- 与 ``` 开头的行没有清单句价值——跳过取下一行（上一版会把「---」当清单句）
  const divider = mk('t-dv', 'normal', '---\n做完了');
  expect(buildBatchWakeBody([divider], [], []).split('\n')).toContain('- t-dv（已完成）：做完了');
  const fence = mk('t-fc', 'normal', '```\ncode here\n```');
  expect(buildBatchWakeBody([fence], [], []).split('\n')).toContain('- t-fc（已完成）：code here');
  // listLine 为空白 → 先回落正文第一个非空行（parse 出空 title 的旧格式
  // needs_input 有 prompt 可用），仍为空才落「（无正文）」
  const blankListLine: ReceiptItem = { ...mk('t-bl', 'normal'), listLine: '   ' };
  expect(buildBatchWakeBody([blankListLine], [], []).split('\n')).toContain('- t-bl（已完成）：做完了');
  const allEmpty: ReceiptItem = { ...mk('t-ne', 'normal', '  '), listLine: '' };
  expect(buildBatchWakeBody([allEmpty], [], []).split('\n')).toContain('- t-ne（已完成）：（无正文）');
});

// ══════════════════════════════════════════════════════════════════════════
// ReceiptDelivery 类级流程（假端口）
// ══════════════════════════════════════════════════════════════════════════

/** 可控假端口：记录 inject / wake 调用，周期 / 在途 / 忙碌三态测试体手翻 */
function mkPorts(
  opts: { injectResult?: boolean; onInject?: () => void } = {},
): {
  ports: ReceiptDeliveryPorts;
  injected: ReceiptItem[];
  wakes: Array<{ items: ReceiptItem[]; variant: 'batch' | 'exception' }>;
  setCycleOpen: (open: boolean) => void;
  setInFlight: (n: number) => void;
  setBusy: (busy: boolean) => void;
} {
  const injected: ReceiptItem[] = [];
  const wakes: Array<{ items: ReceiptItem[]; variant: 'batch' | 'exception' }> = [];
  let cycleOpen = true;
  let inFlight = 0;
  let busy = false;
  const ports: ReceiptDeliveryPorts = {
    isCycleOpen: () => cycleOpen,
    inFlightCount: () => inFlight,
    isLeaderBusy: () => busy,
    inject: (item) => {
      opts.onInject?.(); // 注入尝试的副作用钩子（I-4：模拟尝试期间周期闭合）
      if (opts.injectResult === false) return false;
      injected.push(item);
      return true;
    },
    wake: (items, variant) => wakes.push({ items, variant }),
  };
  return {
    ports,
    injected,
    wakes,
    setCycleOpen: (open) => { cycleOpen = open; },
    setInFlight: (n) => { inFlight = n; },
    setBusy: (b) => { busy = b; },
  };
}

describe('ReceiptDelivery 类级流程', () => {
  it('同键重复落定只投递一次', () => {
    const { ports, wakes, setCycleOpen, setInFlight } = mkPorts();
    const q = new ReceiptDelivery(ports);
    const item = mk('t-1', 'normal');
    setCycleOpen(false); // 周期闭合 → drop 也是「已处理」
    q.settle(item);
    q.settle(item);
    expect(wakes).toHaveLength(0);
    // 重复的 drop 不再走判定（去重命中即丢弃）——用周期重开后的第二次 settle 证明
    setCycleOpen(true);
    setInFlight(0);
    q.settle(item);
    expect(wakes).toHaveLength(0); // 同键第二次落定被查重丢弃，不叫起
  });

  it('在途 > 0 时普通回执进待发集合，归零时一次叫起全部', () => {
    const { ports, wakes, setInFlight } = mkPorts();
    const q = new ReceiptDelivery(ports);
    setInFlight(1);
    q.settle(mk('t-1', 'normal'));
    expect(wakes).toHaveLength(0);
    expect(q.heldItems('sess-1').map((i) => i.taskId)).toEqual(['t-1']);
    setInFlight(0);
    q.settle(mk('t-2', 'normal'));
    expect(wakes).toHaveLength(1);
    expect(wakes[0]!.variant).toBe('batch');
    expect(wakes[0]!.items.map((i) => i.taskId)).toEqual(['t-1', 't-2']);
    expect(q.heldItems('sess-1')).toEqual([]); // 叫起后待发集合清空
  });

  it('例外回执立即叫起，暂存条目一并带上', () => {
    const { ports, wakes, setInFlight } = mkPorts();
    const q = new ReceiptDelivery(ports);
    setInFlight(1);
    q.settle(mk('t-1', 'normal')); // 暂存
    q.settle(mk('t-2', 'exception')); // 例外：不等归零
    expect(wakes).toHaveLength(1);
    expect(wakes[0]!.variant).toBe('exception');
    expect(wakes[0]!.items.map((i) => i.taskId)).toEqual(['t-1', 't-2']);
  });

  it('挂起期间只进待发集合；onLeaderTurnStarted 清待发并解除挂起', () => {
    const { ports, wakes, setInFlight } = mkPorts();
    const q = new ReceiptDelivery(ports);
    q.suspend('sess-1');
    q.settle(mk('t-1', 'normal'));
    expect(wakes).toHaveLength(0);
    expect(q.heldItems('sess-1').map((i) => i.taskId)).toEqual(['t-1']);
    q.onLeaderTurnStarted('sess-1');
    expect(q.heldItems('sess-1')).toEqual([]);
    // 解除挂起后恢复判定路径
    setInFlight(0);
    q.settle(mk('t-2', 'normal'));
    expect(wakes).toHaveLength(1);
  });

  it('已注入未确认的回执在 onLeaderIdle 重投并返回 true；确认后不重投', () => {
    const { ports, wakes, injected, setBusy } = mkPorts();
    const q = new ReceiptDelivery(ports);
    setBusy(true);
    q.settle(mk('t-1', 'normal'));
    expect(injected).toHaveLength(1); // 忙 → 注入
    expect(wakes).toHaveLength(0);
    // 空闲边沿：未确认 → 重投（wake），返回 true
    expect(q.onLeaderIdle('sess-1')).toBe(true);
    expect(wakes).toHaveLength(1);
    expect(wakes[0]!.items.map((i) => i.taskId)).toEqual(['t-1']);
    // 再一次空闲：已重投过，不再重投
    expect(q.onLeaderIdle('sess-1')).toBe(false);
    expect(wakes).toHaveLength(1);
  });

  it('已读确认（按 taskId#round 匹配）后 onLeaderIdle 不重投', () => {
    const { ports, wakes, setBusy } = mkPorts();
    const q = new ReceiptDelivery(ports);
    setBusy(true);
    q.settle(mk('t-1', 'normal'));
    q.onReceiptRead('t-1#1'); // receiptKey(taskId, round) 形状（Task 4 线协议）
    expect(q.onLeaderIdle('sess-1')).toBe(false);
    expect(wakes).toHaveLength(0);
  });

  it('clear 清空该会话的全部队列状态', () => {
    const { ports, wakes, setBusy, setInFlight } = mkPorts();
    const q = new ReceiptDelivery(ports);
    setBusy(true);
    q.settle(mk('t-1', 'normal')); // 注入未确认
    setBusy(false);
    setInFlight(1);
    q.settle(mk('t-2', 'normal')); // 暂存
    q.clear('sess-1');
    expect(q.heldItems('sess-1')).toEqual([]);
    expect(q.onLeaderIdle('sess-1')).toBe(false); // 未确认表也清了
    setInFlight(0);
    q.settle(mk('t-1', 'normal')); // clear 后 processedKeys 清空——同键可重新处理
    expect(wakes).toHaveLength(1);
  });

  // ── AL-R16：回执身份 = (taskId, round, status) 三元组 ──
  it('B18：撞车登记等待期间周期闭合（队列已 clear）→ 迟到登记不重建状态，闭合后收尾边沿零重投', () => {
    // 生产时序：撞车叫起挂占道循环 c 步等登记期间，硬超时 / 停止触发周期闭合
    //（receiptDelivery.clear 整份删除队列状态）——迟到的 markInjected 不得经
    // stateOf 惰性重建状态，否则子进程未回已读时，闭合后的收尾边沿
    //（onLeaderIdle）会把这笔幽灵待确认重投叫起一次
    const { ports, wakes, setBusy } = mkPorts();
    const q = new ReceiptDelivery(ports);
    setBusy(true);
    q.settle(mk('t-1', 'normal')); // 先有真实队列状态（常规注入路径产生）
    q.clear('sess-1'); // 周期闭合清理：状态整份删除
    q.markInjected([mk('t-2', 'normal')]); // 迟到的撞车登记（c 步）——状态已不存在
    expect(q.onLeaderIdle('sess-1')).toBe(false); // 闭合后的收尾边沿：零重投
    expect(wakes).toHaveLength(0);
  });

  // ── B20（13-D2a 评审）：B18 的残余窗口——闭合与迟到登记之间若有回执经
  // settle 进队列，settle 首句的 stateOf 会在判 drop 之前重建状态，「状态
  // 存在」不再说明本批仍有效。修法：登记条件加「该键仍在 processedKeys 里」
  //（键只经 settle 入处理集；闭合后队列清空，重建的状态不含旧批的键）。
  it('B20：闭合后又有一条别的回执进队列（settle 重建状态）→ 迟到的撞车登记不生效，收尾边沿零重投', () => {
    const { ports, wakes, setBusy, setCycleOpen } = mkPorts();
    const q = new ReceiptDelivery(ports);
    setBusy(true);
    q.settle(mk('t-1', 'normal')); // 撞车批先经 settle（键进旧状态的 processedKeys）
    q.clear('sess-1'); // 撞车等待期间周期闭合：状态整份删除
    setCycleOpen(false);
    q.settle(mk('t-3', 'normal')); // 闭合后另一条回执进队列：settle 首句重建状态（判定 drop，只落行）
    q.markInjected([mk('t-1', 'normal'), mk('t-2', 'normal')]); // 迟到的撞车登记——旧批键不在新状态的 processedKeys
    // 去掉键存在条件的变异下：旧批登记进重建的状态，本断言红（true）且 wakes 1
    expect(q.onLeaderIdle('sess-1')).toBe(false); // 收尾边沿：零重投
    expect(wakes).toHaveLength(0);
  });

  it('AL-R16：同一 (taskId, round) 先 needs_input 后 cancelled 两次都投递；同键同状态重复只投一次', () => {
    const { ports, wakes, injected } = mkPorts();
    const q = new ReceiptDelivery(ports);
    const needsInput: ReceiptItem = {
      ...mk('t-1', 'exception'),
      status: 'needs_input',
      kind: 'exception',
      key: receiptIdentity('t-1', 1, 'needs_input'),
    };
    const cancelled: ReceiptItem = {
      ...mk('t-1', 'exception'),
      status: 'cancelled',
      kind: 'exception',
      key: receiptIdentity('t-1', 1, 'cancelled'),
    };
    // 第一次：needs_input 例外叫起
    q.settle(needsInput);
    expect(wakes).toHaveLength(1);
    // 第二次：cancelled（同 taskId 同 round、状态不同）→ 照常投递
    q.settle(cancelled);
    expect(wakes).toHaveLength(2);
    expect(wakes[1]!.items.map((i) => i.key)).toEqual([cancelled.key]);
    // 同键同状态重复落定 → 丢弃
    q.settle({ ...cancelled });
    expect(wakes).toHaveLength(2);
    expect(injected).toHaveLength(0);
  });

  // ── I-4：注入失败回落（§6.8「steer 失败 → 回落空闲路径」是 D19 的安全网）──
  it('注入失败回落（一）：空闲且在途归零 → 回落为叫起', () => {
    const { ports, wakes, injected, setBusy, setInFlight } = mkPorts({ injectResult: false });
    const q = new ReceiptDelivery(ports);
    setBusy(true); // 判定忙 → inject
    setInFlight(0);
    q.settle(mk('t-1', 'normal'));
    expect(injected).toHaveLength(0); // inject 返回 false（未确认表不入）
    expect(wakes).toHaveLength(1); // 回落空闲路径 → 叫起
    expect(wakes[0]!.variant).toBe('batch');
    expect(q.heldItems('sess-1')).toEqual([]);
  });

  it('注入失败回落（二）：仍有在途链 → 回落为暂存', () => {
    const { ports, wakes, setBusy, setInFlight } = mkPorts({ injectResult: false });
    const q = new ReceiptDelivery(ports);
    setBusy(true);
    setInFlight(2); // 回落判定时仍有在途 → 攒齐暂存
    q.settle(mk('t-1', 'normal'));
    expect(wakes).toHaveLength(0);
    expect(q.heldItems('sess-1').map((i) => i.taskId)).toEqual(['t-1']);
  });

  it('注入失败回落（三）：注入尝试期间周期闭合 → 回落重判为丢弃（I-4：走真实两段路径）', () => {
    const { ports, wakes, setBusy, setCycleOpen } = mkPorts({
      injectResult: false,
      // inject 端口在返回 false 的同时把周期翻成 false——模拟「注入尝试期间
      // 周期闭合」的竞态：首次判定走 inject（open）→ 失败 → 回落重判（closed）
      // → 丢弃。若回落实现错误（如直接叫起），本用例红
      onInject: () => setCycleOpen(false),
    });
    const q = new ReceiptDelivery(ports);
    setBusy(true);
    q.settle(mk('t-1', 'normal'));
    expect(wakes).toHaveLength(0);
    expect(q.heldItems('sess-1')).toEqual([]);
  });

  it('L40①：注入端口**抛错**回落（B13 路径）到 hold——普通回执且回落重判时仍有在途 → 攒齐暂存', () => {
    // B13 之后注入端口抛错按「未注入」处理、走同一 fallback 重判。上方回落
    // （二）（三）走的是「返回 false」路径（不经 catch）——本条与下条钉
    // **抛错**形态的 hold / drop 两个分支，防住「catch 分支不再回落」的回归
    const { ports, wakes, setBusy, setInFlight } = mkPorts({
      onInject: () => {
        throw new Error('注入通道炸了（桩）');
      },
    });
    const q = new ReceiptDelivery(ports);
    setBusy(true);
    setInFlight(2); // 回落重判时仍有在途 → 攒齐暂存
    q.settle(mk('t-1', 'normal'));
    expect(wakes).toHaveLength(0);
    expect(q.heldItems('sess-1').map((i) => i.taskId)).toEqual(['t-1']);
  });

  it('L40①：注入端口**抛错**回落（B13 路径）到 drop——回落重判时周期已闭合 → 丢弃', () => {
    const { ports, wakes, setBusy, setCycleOpen } = mkPorts({
      onInject: () => {
        // 抛错的同时翻转周期——模拟「注入尝试期间周期闭合」的竞态
        setCycleOpen(false);
        throw new Error('注入通道炸了（桩）');
      },
    });
    const q = new ReceiptDelivery(ports);
    setBusy(true);
    q.settle(mk('t-1', 'normal'));
    expect(wakes).toHaveLength(0);
    expect(q.heldItems('sess-1')).toEqual([]);
  });

  it('AL-R16：一个已读确认把该 (taskId, round) 的两个未确认项都标记为已确认', () => {
    const { ports, wakes, injected, setBusy } = mkPorts();
    const q = new ReceiptDelivery(ports);
    setBusy(true);
    const needsInput: ReceiptItem = {
      ...mk('t-1', 'exception'),
      status: 'needs_input',
      key: receiptIdentity('t-1', 1, 'needs_input'),
    };
    const cancelled: ReceiptItem = {
      ...mk('t-1', 'exception'),
      status: 'cancelled',
      key: receiptIdentity('t-1', 1, 'cancelled'),
    };
    q.settle(needsInput); // 注入（忙）
    q.settle(cancelled); // 注入（忙）——两个未确认项
    expect(injected).toHaveLength(2);
    // 一条已读确认（content 仍为 { task_id, round }——receiptKey 形状）
    q.onReceiptRead('t-1#1');
    expect(q.onLeaderIdle('sess-1')).toBe(false);
    expect(wakes).toHaveLength(0); // 两个项都已确认，零重投
  });
});
