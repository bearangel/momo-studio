// electron/src/main/agent/receipt-delivery.ts
//
// 回执投递队列（设计 2026-11-26-autonomous-leader-continuous-reply §6.4 / §6.5 /
// §6.7 / §6.8）——「结果按用户中途插话的方式回到主 agent」的主进程发送方判定面。
//
// 职责分两层：
//   - 纯函数判定（classifyReceipt / decideDelivery / buildBatchWakeBody /
//     buildExceptionWakeBody）：无状态、可表格化测试；
//   - ReceiptDelivery 类：每会话一份队列状态（待发集合 / 已注入未确认表 /
//     挂起标记 / 已处理键），settle 落定入口按 decideDelivery 执行投递动作。
//
// 端口（ReceiptDeliveryPorts）由 RouterService 装配——本模块不 import
// RouterService / cycle-lifecycle / session-lane（避免环），只定义形状。
//
// AL-R16（控制方裁定）：回执的身份是 (taskId, round, status) 三元组——同链同轮
// 先「需裁决」后「已被用户取消」的两次落定都要投递；已读确认事件仍按
// (taskId, round) 匹配（Task 4 线协议契约 { task_id, round } 有形状锁不变）。
//
// 不变量锚点：INV-1（一条链一轮至多读到一次——去重键即 receiptIdentity）、
// INV-3（空闲且有在途 → 完成类只暂存）、INV-6（注入以子进程「已读」确认为准，
// 未确认的在空闲边沿重投）。
import { logger } from '../logger';
import type { ReceiptStatus } from './receipt-meta';

/** 回执类别：normal 完成类（攒齐再叫）；exception 例外（立即投递） */
export type ReceiptKind = 'normal' | 'exception';

/** 投递队列的单条回执（落定即构造——正文与落库行同源，见 RouterService） */
export interface ReceiptItem {
  /** 队列去重键：receiptIdentity(taskId, round, status)——AL-R16 三元组身份 */
  key: string;
  sessionId: string;
  pmAssignmentId: string;
  taskId: string;
  round: number;
  status: ReceiptStatus;
  /**
   * 回执内层正文（结果本身；needs_input 即裁决模板）——叫起清单行的
   * 「正文首行」取它（I-6 / §6.7：触发语只列清单、不重复落库包装标题）。
   */
  body: string;
  /**
   * 回执落库行全文（含标题行与验收指引）——忙时注入的正文用它（§6.8「正文
   * 用回执全文，回合内看不到回执行，必须自包含」：busy 场景模型读不到回执行，
   * 注入行缺 taskId 与 accept_task 指引即无法验收）。缺省回落 body。
   */
  fullBody?: string;
  /**
   * 清单行「正文首行」段该用的那一句（B6 / §6.7：由生成侧给出——needs_input
   * 即裁决标题，内层正文首行是「【需裁决】任务链…」标题，直接取它会把任务号
   * 与「裁决」各写两遍；其余状态为内层正文第一个非空行并修剪）。缺省回落
   * firstNonEmptyLine(body)；修剪后仍为空由 itemLine 兜底。
   */
  listLine?: string;
  /**
   * 回执行是否真的落了库（B2）：persistChainReceipt 的落库结果——查重命中
   * （行已进历史）与落行成功为 true，落库异常为 false；缺省 true（历史条目
   * 与既有构造方）。false 时 §6.7「正文已由回执行进入历史」的前提被打破：
   * 叫起触发语对该条自包含（清单行带全文）、批次尾行不再指回「上方回执行」；
   * 忙时注入恒用全文（fullBody），不受本标记影响。
   */
  rowPersisted?: boolean;
  kind: ReceiptKind;
  /** 子链工具调用数（随注入下发，子进程 drain 据此追扣预算；恒带数值，缺省 0） */
  toolCallsUsed: number;
}

/** 叫起时「等它处理的链」条目（§6.7：submitted 待验收 / waiting_leader 待你裁决；
 * waiting_user（等用户答复，未登记问题包）不进叫起清单——awaitingLeaderChains
 * 已把它过滤掉，等的是用户不是主 agent，I-6） */
export interface AwaitingItem {
  taskId: string;
  state: 'submitted' | 'waiting_leader' | 'waiting_user';
}

/** decideDelivery 的判定输出（类按 kind 执行） */
export type DeliveryAction =
  | { kind: 'inject'; item: ReceiptItem }
  | { kind: 'wake'; items: ReceiptItem[]; variant: 'batch' | 'exception' }
  | { kind: 'hold' }
  | { kind: 'drop' };

/**
 * 回执身份键（AL-R16）：`${taskId}#${round}#${status}`。taskId 不含 `#`
 * （主进程 SAFE_TASK_ID_RE 保证），解析歧义不存在；队列去重与「已注入未确认」
 * 表都以此为键——同键同状态重复落定才丢弃。
 */
export function receiptIdentity(taskId: string, round: number, status: ReceiptStatus): string {
  return `${taskId}#${round}#${status}`;
}

/** 例外判定（§6.5 / D10）：完成是普通；失败 / 需裁决 / 取消与追问轮一律例外 */
export function classifyReceipt(status: ReceiptStatus, opts: { isFollowupRound: boolean }): ReceiptKind {
  if (opts.isFollowupRound) return 'exception';
  return status === 'completed' ? 'normal' : 'exception';
}

/**
 * 路由判定表（§6.4 出队判定序，任务书 Step 1 判定表逐条）：
 *   1. 周期已闭合 → 丢弃（迟到回执只落行）；
 *   2. 主 agent 在忙 → 注入当前回合（§6.8）；
 *   3. 例外 → 立即叫起（暂存条目并入，variant='exception'）；
 *   4. 普通且仍有在途链 → 移入待发集合（攒齐，INV-3）；
 *   5. 普通且在途归零 → 待发集合连同本项一次叫起（variant='batch'）。
 */
export function decideDelivery(input: {
  cycleOpen: boolean;
  leaderBusy: boolean;
  item: ReceiptItem;
  held: ReceiptItem[];
  inFlightCount: number;
}): DeliveryAction {
  if (!input.cycleOpen) return { kind: 'drop' };
  if (input.leaderBusy) return { kind: 'inject', item: input.item };
  if (input.item.kind === 'exception') {
    return { kind: 'wake', items: [...input.held, input.item], variant: 'exception' };
  }
  if (input.inFlightCount > 0) return { kind: 'hold' };
  return { kind: 'wake', items: [...input.held, input.item], variant: 'batch' };
}

/** 回执状态 → 叫起条目状态词（§6.7：已完成 / 失败 / 待你裁决 / 已中断） */
const STATUS_WORD: Record<ReceiptStatus, string> = {
  completed: '已完成',
  failed: '失败',
  needs_input: '待你裁决',
  cancelled: '已中断',
};

/** 等它处理的链状态 → 行内标签（§6.7：待验收 / 待你裁决）。waiting_user 一格
 * 是类型完备性要求的不可达映射：数据源 awaitingLeaderChains 只产 submitted /
 * waiting_leader（waiting_user 被过滤——等用户答复不进清单），本格运行时永不
 * 消费；字面量仅为满足 Record 完整性而保留，删格需改 AwaitingItem 类型面（非
 * 注释清扫范围）。提醒清单另用 REMINDER_WORD，对 waiting_user 有真实词条。 */
const AWAITING_WORD: Record<AwaitingItem['state'], string> = {
  submitted: '待验收',
  waiting_leader: '待你裁决',
  waiting_user: '待你裁决',
};

/**
 * 取第一个非空行并修剪首尾空白（B6：清单行「正文首行」段的取法——内层正文
 * 以空行开头时旧取法（第一行）为空，冒号后悬空；生成侧（buildChainReceiptBody）
 * 与回落侧（listLine 缺省）共用本函数，避免两份重复）。分隔线（`---`）与代码
 * 围栏（``` 开头）行没有信息量——跳过取下一行（修复环 1 Minor：首行是这类行
 * 时会把「---」当成清单句）。
 */
export function firstNonEmptyLine(text: string): string {
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed === '---' || trimmed.startsWith('```')) continue;
    return trimmed;
  }
  return '';
}

/** 清单行正文段的空兜底（B6：§6.7 模板未规定空正文形态——修剪后仍为空时
 * 显式告知「无正文」，胜过悬挂冒号；cancelled 不走本兜底，AL-R20 固定指示优先） */
const EMPTY_LIST_BODY_PLACEHOLDER = '（无正文）';

/** 叫起标题行（§6.7 模板逐字） */
const WAKE_HEADING = '【子 agent 结果已返回】';
/** 叫起结尾行（§6.7 模板逐字） */
const WAKE_TAIL = '完整回执见上方回执行与运行面板。请继续处理。';
/** B2：批次里有回执行未落库时的结尾行——「上方回执行」不覆盖未落库条目（修复环
 * 1 Minor：混合批次对已落库条目有歧义，改成只对未落库条目说「已附」） */
const WAKE_TAIL_ROW_MISSING =
  '未落库的回执正文已附在对应条目内；其余见上方回执行与运行面板。请继续处理。';

/** 全文的续行缩进两格（修复环 1 Minor：多行全文顶格接在清单行后，正文里顶格
 * 的 `- ` 行会被读成同批的另一个条目；first 行接在冒号后不缩进） */
function indentContinuation(text: string): string {
  return text
    .split('\n')
    .map((line, i) => (i === 0 ? line : `  ${line}`))
    .join('\n');
}

/** 全文整体缩进两格（cancelled 未落库形态——全文在固定指示的下一行起，不在
 * 冒号后，每行都缩进以示从属） */
function indentAll(text: string): string {
  return text
    .split('\n')
    .map((line) => `  ${line}`)
    .join('\n');
}

/**
 * 单条回执的清单行：`- <taskId>（<状态词>）：<正文首行>`（只列一行，不重复正文）。
 * AL-R20：cancelled（止损——用户停止/取消/暂停或系统重启，AL-R21）回执的正文
 * 首行是「…可用 dispatch_followup(t-x) 续作」形态（用户止损）——照抄进触发语
 * 会引导主 agent 去追问一条被停掉的链。该行改用固定指示（「不要重新派发」
 * 不再只活在回执行的尾注里），不取正文首行；系统重启同样不应重派，共用本行。
 * B6：正文段优先用生成侧给定的 listLine（needs_input = 裁决标题，不再重复
 * 内层标题）；缺省回落第一个非空行并修剪；listLine 为空白时先回落正文第一个
 * 非空行（修复环 1 Minor——parse 出空 title 的旧格式 needs_input 有 prompt
 * 可用），仍为空才用兜底句。
 * B2：回执行未落库的条目（rowPersisted === false）改带全文——§6.7「正文已由
 * 回执行进入历史」的前提被打破，清单行自包含（§6.8 忙时注入同款取 fullBody，
 * 续行缩进两格防被读成另一个条目）；cancelled 未落库时固定指示在前、全文随后
 * （修复环 1 Minor：尾行说「正文已附」就得真的附）。
 */
function itemLine(item: ReceiptItem): string {
  const head = `- ${item.taskId}（${STATUS_WORD[item.status]}）：`;
  if (item.rowPersisted === false) {
    const full = item.fullBody ?? item.body;
    if (item.status === 'cancelled') {
      return `${head}不要重新派发这条链，等用户指示后再处理。\n${indentAll(full)}`;
    }
    return `${head}${indentContinuation(full)}`;
  }
  if (item.status === 'cancelled') {
    return `${head}不要重新派发这条链，等用户指示后再处理。`;
  }
  const tail = item.listLine ?? firstNonEmptyLine(item.body);
  const trimmed = tail.trim();
  const bodyText =
    trimmed.length > 0 ? trimmed : (firstNonEmptyLine(item.body) || EMPTY_LIST_BODY_PLACEHOLDER);
  return `${head}${bodyText}`;
}

/** 叫起正文公共拼装：标题 → 条目行 → 仍在执行 → 待处理链 → 结尾（§6.7） */
function buildWakeBody(
  items: ReceiptItem[],
  awaiting: AwaitingItem[],
  inFlightTaskIds: string[],
): string {
  const lines: string[] = [WAKE_HEADING];
  for (const item of items) lines.push(itemLine(item));
  if (inFlightTaskIds.length > 0) {
    lines.push(`仍在执行，结果到了会再通知你：${inFlightTaskIds.join('、')}`);
  }
  for (const a of awaiting) lines.push(`- ${a.taskId}：${AWAITING_WORD[a.state]}`);
  // B2：批次里有条目的回执行未落库时，尾行不指回「上方回执行」（那一行不在
  // 历史里——指回会让主 agent 找不到正文）；全部落行时逐字维持原尾行
  lines.push(items.some((i) => i.rowPersisted === false) ? WAKE_TAIL_ROW_MISSING : WAKE_TAIL);
  return lines.join('\n');
}

/** 批次叫起正文（攒齐归零的一次性投递——§6.7 模板） */
export function buildBatchWakeBody(
  items: ReceiptItem[],
  awaiting: AwaitingItem[],
  inFlightTaskIds: string[],
): string {
  return buildWakeBody(items, awaiting, inFlightTaskIds);
}

/**
 * 例外叫起正文（失败 / 需裁决 / 追问轮的立即投递）：条目序与 decideDelivery 的
 * items 序一致（暂存在前、触发的例外在后）——item 为最后一条，held 为其余条目。
 */
export function buildExceptionWakeBody(
  item: ReceiptItem,
  held: ReceiptItem[],
  awaiting: AwaitingItem[],
  inFlightTaskIds: string[],
): string {
  return buildWakeBody([...held, item], awaiting, inFlightTaskIds);
}

/** 收尾提醒清单行状态词（§6.6 提醒变体——与叫起清单的 AWAITING_WORD 不同：
 * waiting_user 在提醒里点名「等用户答复，未登记问题包」） */
const REMINDER_WORD: Record<AwaitingItem['state'], string> = {
  submitted: '待验收',
  waiting_leader: '待你裁决',
  waiting_user: '等用户答复，未登记问题包',
};

/** 收尾提醒标题行（§6.6 模板逐字） */
const REMINDER_HEADING = '【以下事项还在等你处理】';
/** 收尾提醒结尾行（§6.6 模板逐字） */
const REMINDER_TAIL =
  '请处理后再结束；确实需要用户先决定的，说明后结束，系统会把这些事项转给用户。';

/**
 * 收尾提醒正文（D22 / §6.6 提醒变体，RouterService 空闲边沿消费）：主 agent
 * 正常收工、周期内已无在途链，但仍有等它处理的链——叫起一次，正文即清单。
 */
export function buildReminderBody(pending: AwaitingItem[]): string {
  const lines: string[] = [REMINDER_HEADING];
  for (const a of pending) lines.push(`- ${a.taskId}：${REMINDER_WORD[a.state]}`);
  lines.push(REMINDER_TAIL);
  return lines.join('\n');
}

/**
 * 硬超时收尾正文（D17 / §6.6：周期已闭合后向主 agent 投递的专用指令——
 * 走叫起入口，不进回执队列）。RouterService 空闲边沿超时回调消费。
 */
export function buildCycleTimeoutBody(cycleNo: number): string {
  return `【周期已到时限】周期 #${cycleNo} 已到硬超时，在途的子 agent 已中止。已返回的结果见上方回执行，请基于已有结果向用户说明进展；不要再派发。`;
}

/** RouterService 装配的端口面（本模块只依赖形状，不 import 实现） */
export interface ReceiptDeliveryPorts {
  /** 该会话是否有未闭合周期（hasOpenCycle 同口径） */
  isCycleOpen(sessionId: string): boolean;
  /** 该会话周期内的在途链数（in_flight 且 outcome !== 'needs_input'） */
  inFlightCount(sessionId: string): number;
  /** 主 agent 是否有活跃回合（runner.hasActiveForSession 同口径） */
  isLeaderBusy(sessionId: string, pmAssignmentId: string): boolean;
  /** 忙时注入当前回合；steer 发出即 true，送达以 onReceiptRead 为准（D19） */
  inject(item: ReceiptItem): boolean;
  /** 空闲叫起新回合（batch=攒齐批次 / exception=例外） */
  wake(items: ReceiptItem[], variant: 'batch' | 'exception'): void;
}

/** 每会话队列状态（ReceiptDelivery 内部——按会话分份） */
interface SessionQueueState {
  /** 待发集合：攒齐期间暂存的完成类回执（§6.4） */
  held: ReceiptItem[];
  /** 已注入未确认的回执（key=receiptIdentity）——D19 空闲边沿重投的依据 */
  awaitingConfirm: Map<string, ReceiptItem>;
  /** 已处理键（receiptIdentity 全集）——同键重复落定的查重依据（INV-1） */
  processedKeys: Set<string>;
  /** 挂起（预算耗尽等——D16 挂起期间暂停投递，待发保留） */
  suspended: boolean;
  /** 本会话链的主 agent（首个落定条目的 pmAssignmentId）。无业务消费方——
   * onPmIdle 按 sessionId 过滤、isLeaderBusy 用条目自带的 pmAssignmentId；
   * 唯一的读取点是 stateOf 的补位分支自读（首到条目为空时补位，C19 改准）。
   * 清单 C6 可选项：确认死代码后可整字段删除，本期不动 */
  pmAssignmentId: string;
}

/**
 * 每会话回执投递队列。落定入口 settle 的执行序：
 *   查重（同 receiptIdentity 已处理 → 丢弃记日志）→ 挂起中直进待发集合 →
 *   否则 decideDelivery 执行（inject 失败回落空闲路径 §6.8）。
 */
export class ReceiptDelivery {
  private readonly states = new Map<string, SessionQueueState>();

  constructor(private readonly ports: ReceiptDeliveryPorts) {}

  /** 取（或惰性建）该会话的队列状态；已有状态时 pmAssignmentId 以先到者为准 */
  private stateOf(sessionId: string, pmAssignmentId: string): SessionQueueState {
    let st = this.states.get(sessionId);
    if (!st) {
      st = {
        held: [],
        awaitingConfirm: new Map(),
        processedKeys: new Set(),
        suspended: false,
        pmAssignmentId,
      };
      this.states.set(sessionId, st);
    } else if (st.pmAssignmentId === '' && pmAssignmentId !== '') {
      // suspend 先于首条落定建状态的补位：真实归属以首个落定条目为准
      st.pmAssignmentId = pmAssignmentId;
    }
    return st;
  }

  /**
   * 落定入口（链落定 → 落回执行 → 本方法）：判重、判挂起、执行投递动作。
   * 同键（taskId+round+status）重复落定丢弃并记日志——INV-1 的队列侧守卫。
   */
  settle(item: ReceiptItem): void {
    const st = this.stateOf(item.sessionId, item.pmAssignmentId);
    if (st.processedKeys.has(item.key)) {
      logger.info('回执重复落定，按已处理丢弃', {
        sessionId: item.sessionId,
        taskId: item.taskId,
        round: item.round,
        status: item.status,
      });
      return;
    }
    st.processedKeys.add(item.key);
    // 挂起期间暂停投递（D16）：不叫起不注入，待发回执保留（续期后的回合从历史读到）
    if (st.suspended) {
      st.held.push(item);
      logger.info('主 agent 挂起中，回执进待发集合暂存', {
        sessionId: item.sessionId,
        taskId: item.taskId,
        held: st.held.length,
      });
      return;
    }
    const action = decideDelivery({
      cycleOpen: this.ports.isCycleOpen(item.sessionId),
      leaderBusy: this.ports.isLeaderBusy(item.sessionId, item.pmAssignmentId),
      item,
      held: st.held,
      inFlightCount: this.ports.inFlightCount(item.sessionId),
    });
    this.execute(item.sessionId, st, action, item);
  }

  /** 执行判定输出（settle 与注入失败回落的共用出口；item = 本条落定的回执） */
  private execute(sessionId: string, st: SessionQueueState, action: DeliveryAction, item: ReceiptItem): void {
    switch (action.kind) {
      case 'drop':
        // 迟到回执只落行不投递（§6.4 出队第 1 步）
        logger.info('回执迟到（周期已闭合），只落行不投递', { sessionId, taskId: item.taskId });
        break;
      case 'hold':
        st.held.push(item);
        logger.info('回执暂存（攒齐：主 agent 空闲且周期内仍有在途链）', {
          sessionId,
          taskId: item.taskId,
          held: st.held.length,
          inFlight: this.ports.inFlightCount(sessionId),
        });
        break;
      case 'inject': {
        // B13（13-D1b）：注入端口抛错按「未注入」处理（带上下文 warn）——与
        // 返回 false 同走回落路径（§6.8「steer 调用失败 → 回落空闲路径」，
        // 抛错是调用失败的一种）。否则异常一路向上传播，而键已在 processedKeys
        // ——既不在待确认、也不在暂存，队列对它的投递与叫起就此丢失（回执行
        // 本身已落库，下一回合会从历史重放读到——丢的不是结果，是即时通知）。
        // 绿灯路径逐字不变：端口正常返回 true / false 的行为与改前完全相同。
        let injected = false;
        try {
          injected = this.ports.inject(action.item);
        } catch (err) {
          logger.warn('注入端口抛错，按未注入处理、回落空闲路径', {
            sessionId,
            taskId: action.item.taskId,
            round: action.item.round,
            status: action.item.status,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        if (injected) {
          st.awaitingConfirm.set(action.item.key, action.item);
          logger.info('回执已注入主 agent 当前回合（待已读确认）', {
            sessionId,
            taskId: action.item.taskId,
          });
        } else {
          // steer 失败（流恰好结束）→ 回落空闲路径（§6.8）：按不忙重判一次
          logger.info('注入通道不可用，回落空闲路径', { sessionId, taskId: action.item.taskId });
          const fallback = decideDelivery({
            cycleOpen: this.ports.isCycleOpen(sessionId),
            leaderBusy: false,
            item: action.item,
            held: st.held,
            inFlightCount: this.ports.inFlightCount(sessionId),
          });
          this.execute(sessionId, st, fallback, item);
        }
        break;
      }
      case 'wake':
        st.held = []; // 暂存条目已并入叫起批次
        this.ports.wake(action.items, action.variant);
        logger.info('回执叫起主 agent 新回合', {
          sessionId,
          variant: action.variant,
          count: action.items.length,
        });
        break;
    }
  }

  /**
   * 撞车注入的登记（D19 / 13-D1c 修复环 Important 1；B18 收窄）：回执叫起与
   * 「主 agent 刚开一个回合」撞车时，占道循环 a 步逐条注入不经 settle 的
   * inject 分支——注入成功后由调用方把本批登记进待确认表，与队列 inject
   * 分支成功后的登记同一写法。未回已读的条目在空闲边沿照常重投（D19「调用
   * 成功不等于送达」）；已读确认走 onReceiptRead 的既有匹配（taskId#round）。
   * B18（13-D1c 复审 Minor N2）：只登记**已存在**的会话状态——撞车叫起挂
   * 占道循环 c 步等登记期间队列被 clear（调用方仅三处，都在 router-service.ts：
   * endCycle 周期闭合、onCycleHardTimeout 硬超时闭合、stopAll 急停）后，
   * 迟到的注入不得经 stateOf 惰性重建状态；若惰性重建，
   * 子进程未回已读时闭合后的收尾边沿仍会重投叫起一次。
   * B20（13-D2a 评审）：B18 的残余窗口——闭合与迟到登记之间若有回执经
   * settle 进队列，settle 首句的 stateOf 会在判 drop 之前重建状态，「状态
   * 存在」不再说明本批仍有效。登记再加一道：该键仍在 processedKeys 里
   * （键只经 settle 入处理集；闭合后队列清空，重建的状态不含旧批的键，
   * 即说明这一批已随周期作废——回执行已落库，历史重放兜底）。绿灯路径
   * 逐字不变：常规撞车注入的键都先经 settle 入了处理集，登记不受影响。
   */
  markInjected(items: ReceiptItem[]): void {
    for (const item of items) {
      const st = this.states.get(item.sessionId);
      if (!st) continue;
      if (!st.processedKeys.has(item.key)) continue;
      st.awaitingConfirm.set(item.key, item);
    }
  }

  /**
   * 已读确认（D19）：key 为 receiptKey(taskId, round) 形状（Task 4 线协议
   * content = { task_id, round } 不变）——该链该轮的**全部**未确认项（不论状态，
   * AL-R16）标记为已确认并记入已处理键。
   */
  onReceiptRead(key: string): void {
    for (const st of this.states.values()) {
      for (const [itemKey, item] of st.awaitingConfirm) {
        if (`${item.taskId}#${item.round}` === key) {
          st.awaitingConfirm.delete(itemKey);
          st.processedKeys.add(itemKey);
        }
      }
    }
  }

  /**
   * 主 agent 开启新回合（任意入口：用户消息 / 人工答复 / 叫起——车道登记通知）：
   * 待发回执已在它的历史里（行已落库、cycleCtx.receipts 原子重放），清空待发
   * 集合并解除挂起；已注入未确认的项一并清——它们同样已进本回合历史（重放
   * 承担呈现），保留会在「重放不回已读 → 空闲重投 → 又重放」间成环。
   */
  onLeaderTurnStarted(sessionId: string): void {
    const st = this.states.get(sessionId);
    if (!st) return;
    const heldCount = st.held.length;
    const pendingCount = st.awaitingConfirm.size;
    st.held = [];
    st.awaitingConfirm.clear();
    st.suspended = false;
    if (heldCount > 0 || pendingCount > 0) {
      logger.info('主 agent 开启新回合，队列暂存与未确认项清空（回执行已进本回合历史）', {
        sessionId,
        held: heldCount,
        pendingConfirm: pendingCount,
      });
    }
  }

  /**
   * 空闲边沿（主 agent 回合结束，D19）：仍有未确认的注入 → 按未投递回到空闲
   * 路径重投（一次叫起全部），返回是否因此叫起了回合；无未确认项返回 false。
   */
  onLeaderIdle(sessionId: string): boolean {
    const st = this.states.get(sessionId);
    if (!st) return false;
    if (st.suspended) return false; // 挂起期间暂停投递（D16）
    if (st.awaitingConfirm.size === 0) return false;
    const items = [...st.awaitingConfirm.values()];
    st.awaitingConfirm.clear();
    this.ports.wake(items, 'batch');
    logger.info('空闲边沿重投未确认回执', { sessionId, count: items.length });
    return true;
  }

  /** 挂起（预算耗尽——D16：挂起期间暂停投递，待发回执保留） */
  suspend(sessionId: string): void {
    // pmAssignmentId 以空串占位——首个落定条目经 stateOf 的补位分支回填
    const st = this.stateOf(sessionId, '');
    st.suspended = true;
  }

  /** 清空该会话的全部队列状态（调用方仅三处，都在 router-service.ts：endCycle 周期闭合 / onCycleHardTimeout 硬超时闭合 / stopAll 急停） */
  clear(sessionId: string): void {
    this.states.delete(sessionId);
  }

  /** 读待发集合（流程测试读队列状态） */
  heldItems(sessionId: string): ReceiptItem[] {
    return [...(this.states.get(sessionId)?.held ?? [])];
  }

  /** 读已处理键快照（流程测试读队列状态，只读——B20 流程锁的前提自证「状态
   * 确已重建」用：闭合清队列后经 settle 惰性重建的状态里，处理集应恰含迟到
   * 落定那条的键、不含已随周期作废旧批的键） */
  __processedKeysForTest(sessionId: string): string[] {
    return [...(this.states.get(sessionId)?.processedKeys ?? [])];
  }
}
