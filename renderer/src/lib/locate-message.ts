// renderer/src/lib/locate-message.ts
//
// 任务双锚点定位链路（G2 spec §4.2）：
//   - locateMessage：来源消息定位——selectSession（如需）→ loadOlder 循环直到
//     命中或 hasMore=false（服务端权威终止；防御上限 200 批）；加载侧失败
//     （loadOlderError / 无进展）即刻如实降级，不空转也不误报撤回
//   - locateTaskExecution：执行会话定位——锚点 = 顶层消息中 task_id 命中任务
//     id 的最新一条（kickoff 行，session-service 落库；agent 回复行落链 id
//     属另一 ID 空间不参与）。锚点可能在首屏窗口之外（执行会话长对话 /
//     复用会话）→ 与 locateMessage 同一翻页循环；穷尽未见 → 会话照进 +
//     toast 说明（旧任务无锚点数据 / 已被撤回），不误报失败
//   - revealMessage：切 im 视图 + 双 rAF 等桥注册 → timeline-scroll-bridge 的
//     scrollToMessage（虚拟化定位流：flatIndexOf 查表 → scrollToIndex 居中 →
//     flash；flash 由桥内部做，本函数只消费布尔——2026-12-13 Task 7，spec
//     2026-12-13 §2.2 末行 + 附录 A · C2）
//   - isTopLevelMessage：MessageList 顶层渲染口径单源（两处消费防漂移）
// 悬空 sourceMessageId（撤回后硬删）→ toast 如实告知，返回 message-missing。
import { useSessionStore } from '../stores/session.store';
import { useUiStore } from '../stores/ui.store';
import { showToast } from '../components/ui/Toast';
import type { ImMessage } from '../ipc/types';
import { isReceiptRow, RECEIPT_ROW_PREFIX } from './receipt-meta';
import { getTimelineScroll } from './timeline-scroll-bridge';

export type LocateResult = 'located' | 'entered' | 'message-missing';

/**
 * loadOlder 循环防御上限（批）——正常由服务端 hasMore 权威终止。
 * 200 批 × 页 50 = 1 万行（时间线虚拟化 Task 3，spec 2026-12-13 §2.3 + 附录
 * A · C3：原 50 批恰覆盖 2500 行，3500 行会话定位最旧消息会假报「消息不存在」
 * ——对「几千条常态」的用户是假错误；防御上限语义不变，只抬覆盖面）。
 */
const MAX_LOAD_OLDER_BATCHES = 200;

/** MessageList 顶层渲染口径（v1.4 嵌套过滤的单一真相源） */
export type DispatchChainPredicate = (taskId: string) => boolean;

/**
 * 泳道里程碑 body 前缀（spec 2026-11-22-dispatch-scheduling-linearization §6.2）：
 * 需队长/用户决策或知晓的节点行——保持顶层渲染并带链入口 chip。
 * 生产端：deliverAdjudicationToPm（需裁决）/
 * agent-runner·dispatch-task-ledger·run-orphan-sweeper（任务链中断）。
 * 【待验收】前缀仅存量历史行可达——acceptance 直投通道已随 P4 清场退役
 * （原生产端 deliverAcceptanceToPm 已删），前缀保留供历史会话归属判定。
 */
const LANE_MILESTONE_PREFIXES = ['【需裁决】', '【待验收】', '【任务链中断】'] as const;

/** 泳道里程碑行判定（body 前缀类，sender 必须 system）——保持顶层 */
export function isLaneMilestoneRow(msg: ImMessage): boolean {
  return msg.sender === 'system' && LANE_MILESTONE_PREFIXES.some((p) => msg.body.startsWith(p));
}

/**
 * 顶层口径（P3 泳道调整，spec §6.2；回执行标记口径见 autonomous-leader 设计 §7.8）：
 *   - 子 agent 行（parentStreamSessionId）维持非顶层（归泳道 body）
 *   - 里程碑行（isLaneMilestoneRow 前缀类）保持顶层——决策入口不折叠
 *   - 带合法结构化标记的回执行（isReceiptRow）→ 顶层（回执行进对话流，
 *     §7.8——判定先于「过程行 → 非顶层」，否则会被泳道口径吞掉）；没有
 *     标记的旧回执行维持泳道口径（不进对话流，只在运行面板可见）
 *   - 过程行（回执行前缀）且 taskId 命中 dispatch 链 → 非顶层（归泳道 body）；
 *     两 ID 空间口径：消息行 taskId 与 task store 对账（origin='dispatch' 簿记行
 *     id 即链 id），origin='user' 任务行（kickoff T-xxx）与未命中行不归泳道
 *   - isDispatchChain 缺席（定位链路等无 task store 语境）＝历史行为，零漂移
 */
export function isTopLevelMessage(msg: ImMessage, isDispatchChain?: DispatchChainPredicate): boolean {
  if (msg.eventType === 'io.momo-studio.dispatch') return false;
  if (msg.eventType === 'io.momo-studio.task_reply') return false;
  // C3 周期行（spec 2026-11-22-conversation-cycle-model §8.2）：会话级顶层行，
  // 不进泳道——taskId 恒 null（周期属会话维度），此处显式判定锁语义，
  // 防泳道口径未来演化误收（即使异形行误挂 taskId 也保顶层）
  if (msg.eventType === 'cycle_anchor' || msg.eventType === 'cycle_summary') return true;
  if (msg.parentStreamSessionId !== null) return false;
  if (msg.segmentOf !== null) return false;
  if (msg.sender === 'system' && msg.taskId !== null) {
    if (isLaneMilestoneRow(msg)) return true;
    // 带合法结构化标记的回执行 → 顶层（回执行进对话流）；须先于「过程行 →
    // 非顶层」判定——isReceiptRow 为假（无标记旧回执行 / 交接行）落到下方原口径
    if (isReceiptRow(msg)) return true;
    if (
      isDispatchChain !== undefined &&
      msg.body.startsWith(RECEIPT_ROW_PREFIX) &&
      isDispatchChain(msg.taskId)
    ) {
      return false;
    }
  }
  return true;
}

function nextFrame(): Promise<void> {
  // 双 rAF：先等 React commit（视图切换后 MessageList 挂载注册桥）再查桥
  return new Promise((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
  );
}

/**
 * 切 im 视图并定位到目标消息行（虚拟化定位流，spec 2026-12-13 §2.2 末行 +
 * 附录 A · C2——两锚点消费方之一，另一处 TaskProgressButton.locate）：
 * 双 rAF 等 MessageList 挂载注册桥（Task 5 拆行后行内 DOM 与桥注册同时机）
 * → getTimelineScroll()?.scrollToMessage（flatIndexOf 查表 → scrollToIndex 居中
 * → 双 rAF + 有界重试等行挂载 → DOM 锚点闪烁——flash 由桥内部做，此处只消费
 * 布尔）。
 * 桥未注册（非 im 视图竞态 / 极早时序）或 scrollToMessage 返回 false（查表
 * miss——被过滤的非顶层行 / 行未及挂载）→ false，降级口径与改前一致（调用方
 * 落 entered）：虚拟化后 DOM 只挂视口附近的行，直接 getElementById 对未挂载行
 * 恒 null——旧路径对视口外消息本就静默失效，故不留 DOM 兜底（死代码 + 测试
 * 假绿源）。
 */
export async function revealMessage(messageId: string): Promise<boolean> {
  useUiStore.getState().setActiveView('im');
  await nextFrame();
  const bridge = getTimelineScroll();
  if (bridge === null) return false;
  return bridge.scrollToMessage(messageId);
}

/**
 * 确保会话消息已入 store；失败 toast 并返回 false（调用方中止）。
 * 真实 selectSession 吞错不 reject（getMessages 失败只 set({error})），故除
 * try/catch（防御 + 测试可注入 reject）外，await 后还需 post-check：
 * 成功路径必然写 messagesBySession key（即使空数组），失败路径不写。
 */
async function ensureSession(sessionId: string): Promise<boolean> {
  if (useSessionStore.getState().activeSessionId === sessionId) return true;
  try {
    await useSessionStore.getState().selectSession(sessionId);
  } catch (err) {
    showToast(`进入会话失败: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
  if (!useSessionStore.getState().messagesBySession.has(sessionId)) {
    showToast('进入会话失败');
    return false;
  }
  return true;
}

/** 翻页循环的三种终态（两定位入口共用——语义见 paginateUntilFound） */
type PageOutcome = 'found' | 'exhausted' | 'load-failed';

/**
 * loadOlder 翻页循环（locateMessage / locateTaskExecution 共用单点，防两份
 * 副本漂移）：
 *   - found：isFound 命中（含循环前已加载即命中的快路径）
 *   - exhausted：服务端权威到底（hasMore=false）仍未命中
 *   - load-failed：加载侧失败——loadOlderError 置位，或无进展（loadOlder
 *     no-op：空列表守卫 / 加载中防抖不更新长度）防自旋
 *     （到底空批不属此类：总量恰为页整数倍时末批为空且 hasMore=false——
 *     权威到底走 exhausted，2026-12-13 Task 3 修复）
 */
async function paginateUntilFound(sessionId: string, isFound: () => boolean): Promise<PageOutcome> {
  if (isFound()) return 'found';
  let batches = 0;
  while (
    useSessionStore.getState().hasMoreBySession.get(sessionId) !== false &&
    batches < MAX_LOAD_OLDER_BATCHES
  ) {
    // 无进展基线：loadOlder 存在 no-op 向量（空列表守卫 / 加载中防抖），
    // 这些路径不更新 hasMore——逐轮量长度，无增长即 break 防自旋
    const lenBefore = useSessionStore.getState().messagesBySession.get(sessionId)?.length ?? 0;
    await useSessionStore.getState().loadOlder(sessionId);
    batches += 1;
    if (isFound()) return 'found';
    if (useSessionStore.getState().loadOlderError !== null) {
      // 真实 loadOlder 吞错：set loadOlderError 但不动 hasMore——持续失败时
      // 本轮即如实上报并中止，不空转 50 批后误报「已撤回」
      return 'load-failed';
    }
    const lenAfter = useSessionStore.getState().messagesBySession.get(sessionId)?.length ?? 0;
    if (lenAfter === lenBefore) {
      // 到底空批 ≠ 加载失败：服务端 hasMore=false 是权威终止（消息总量恰为页
      // 整数倍时末批为空——2026-12-13 Task 3：翻页数据侧修复后此路径真正可达，
      // 无进展守卫须让位给权威到底，否则把「到底」误报成「加载失败」）。
      // 无进展守卫只针对 no-op 向量（空列表守卫 / 加载中防抖）——它们不动 hasMore。
      if (useSessionStore.getState().hasMoreBySession.get(sessionId) === false) break;
      return 'load-failed';
    }
  }
  return 'exhausted';
}

/** 定位链路加载侧失败降级：切 im 视图 + 如实 toast（不误报「已撤回」） */
function degradeToLoadFailure(): LocateResult {
  useUiStore.getState().setActiveView('im');
  showToast('定位失败：历史消息加载失败');
  return 'message-missing';
}

/** 来源消息定位（任务详情「来源消息」入口） */
export async function locateMessage(
  sessionId: string,
  messageId: string | null,
): Promise<LocateResult> {
  if (!(await ensureSession(sessionId))) return 'message-missing';
  if (messageId === null) {
    useUiStore.getState().setActiveView('im');
    return 'entered';
  }
  const find = (): boolean =>
    (useSessionStore.getState().messagesBySession.get(sessionId) ?? []).some(
      (m) => m.id === messageId,
    );
  const outcome = await paginateUntilFound(sessionId, find);
  if (outcome === 'load-failed') return degradeToLoadFailure();
  if (outcome === 'exhausted') {
    useUiStore.getState().setActiveView('im');
    showToast('定位失败：消息不存在（可能已被撤回）');
    return 'message-missing';
  }
  return (await revealMessage(messageId)) ? 'located' : 'entered';
}

/**
 * 执行会话定位（任务详情「进入执行会话」入口，全状态可用）。
 * 锚点 = 顶层消息中 task_id 命中的最新一条（kickoff 行）；翻页穷尽未见时
 * 如实区分两类原因：旧任务（定位修复前启动，锚点未落库）或消息已被撤回。
 */
export async function locateTaskExecution(
  taskId: string,
  executionSessionId: string,
): Promise<LocateResult> {
  if (!(await ensureSession(executionSessionId))) return 'message-missing';
  const anchorOf = (): ImMessage | undefined => {
    const msgs =
      useSessionStore.getState().messagesBySession.get(executionSessionId) ?? [];
    return [...msgs].reverse().find((m) => isTopLevelMessage(m) && m.taskId === taskId);
  };
  const outcome = await paginateUntilFound(executionSessionId, () => anchorOf() !== undefined);
  const anchor = anchorOf();
  if (outcome === 'load-failed') return degradeToLoadFailure();
  if (anchor === undefined) {
    // 会话照进（底部最新消息），锚点缺失如实说明——「定位失败」措辞会误导
    // 旧任务数据（锚点从未落库，非本次加载失败）
    useUiStore.getState().setActiveView('im');
    showToast('未找到任务关联消息（旧版本任务或已被撤回），已进入会话');
    return 'entered';
  }
  return (await revealMessage(anchor.id)) ? 'located' : 'entered';
}
