// electron/src/main/task/recurrence.ts
//
// 循环任务规则（spec §7）：规则分族推算 + 完成后续期生成。
// 三族编码——every:Nm|Nh|Nd（间隔）、cron:<5 段表达式>、旧编码 daily@HH:mm /
// weekly@D,HH:mm（换算成 cron）——的解析与「下一个运行时刻」的推算只在
// recurrence-rule.ts（纯规则叶子）有一份；nextRun 是它的单次委托
// （nextRecurrenceRuns 取第 1 个，设计 R1 / R3），非法规则 → null（不抛错，
// spawn 侧静默跳过——规则坏了不能拖垮任务终态处理链）。
import { getDb } from '../storage/db';
import { getTask, insertTask } from '../storage/tasks/repo';
import { logger } from '../logger';
import { describeRecurrence, nextRecurrenceRuns, validateRecurrenceRule } from './recurrence-rule';

/** 推算下次运行时间；规则非法返回 null */
export function nextRun(from: number, rule: string): number | null {
  return nextRecurrenceRuns(rule, from, 1)[0] ?? null;
}

/**
 * 首次运行对齐（设计 R11）：规则属 cron 族且计划开始时间为空 → 返回 now 起算的
 * 下一个时间点；否则 null。只认**原文以 `cron:` 为前缀**的规则——旧编码
 * `daily@` / `weekly@` 换算后虽也是 cron 族，但设计 R11 明文「仍是旧编码的存量
 * 任务保持『启动即跑第一次』」，不能按换算后的族判。`rule` 非字符串（防御）、
 * 或 `scheduledAt` 非 null/undefined（显式计划时间优先）→ null。
 */
export function firstRunAt(
  rule: string | null,
  scheduledAt: number | null | undefined,
  now?: number,
): number | null {
  if (typeof rule !== 'string' || !rule.startsWith('cron:')) return null;
  if (scheduledAt !== null && scheduledAt !== undefined) return null;
  return nextRun(now ?? Date.now(), rule);
}

/**
 * 完成后续期（spec §7.2）：任务带规则且已 completed → 生成下一实例。
 * failed / cancelled / 无规则 / 规则非法 → 静默跳过（链自然停止）。
 * transition 单点调用（agent-runner task-end / task-tools completeTask），
 * 天然无重复 spawn。
 *
 * 2026-11-19 归档聚合：续期成功即自动归档旧实例——已完成泳道只保留活跃
 * 实例（循环任务在看板上恒为「下一次待执行」一条），历史进归档区（按
 * recurrenceChainRoot 聚合展示）。链断分支（规则坏/无规则）不归档：最后
 * 实例留 completed 泳道作循环终点记录，用户可手动归档。
 */
export function spawnNextInstanceIfRecurring(taskId: string): void {
  const task = getTask(taskId);
  if (!task?.recurrenceRule || task.status !== 'completed') return;
  const at = nextRun(task.completedAt ?? Date.now(), task.recurrenceRule);
  if (at === null) {
    logger.warn('循环规则无法解析，链停止', { taskId, rule: task.recurrenceRule });
    return;
  }
  // 链根继承：前任的 root ?? 前任 id——恒等于链上第一个实例的 id（聚合组键）
  const chainRoot = task.recurrenceChainRoot ?? task.id;
  const next = insertTask({
    workspaceId: task.workspaceId,
    title: task.title,
    description: task.description,
    creatorUserId: task.creatorUserId,
    sourceSessionId: task.sourceSessionId,
    assigneeAgentId: task.assigneeAgentId,
    targetTeamId: task.targetTeamId,
    targetSessionId: task.targetSessionId,
    priority: task.priority,
    recurrenceRule: task.recurrenceRule,
    status: 'assigned', // 泳道语义重构 §4.3：续期即入队，下次时间由闸门管——pending 中转退役
    scheduledAt: at,
    recurrenceParentId: task.id,
    recurrenceChainRoot: chainRoot,
    // D8 验收策略继承（2026-11-19）：巡检循环任务的下一轮保持同一策略
    autoAccept: task.autoAccept,
    // D9 会话复用（2026-11-19）：继承上一实例的执行会话——同一循环任务所有轮次
    // 共用一条会话时间线（每轮 kickoff「【任务启动】」天然成分隔符）；否则每轮
    // 新建会话会把会话列表淹没（每小时巡检 = 每天 24 条会话）
    executionSessionId: task.executionSessionId,
    // deadline 不复制（spec §7.2：绝对截止时间对下次运行无意义）
  });
  // 续期成功 → 归档旧实例（幂等：已归档不重写）。直写 UPDATE 照 task-groups
  // 级联先例；不走 updateTask（归档非状态机转移，无转态广播需求）
  const now = Date.now();
  getDb()
    .prepare(`UPDATE tasks SET archived_at = ?, updated_at = ? WHERE id = ? AND archived_at IS NULL`)
    .run(now, now, task.id);
  logger.info('循环任务已续期（旧实例已归档）', { parent: task.id, next: next.id, scheduledAt: at });
}

// ---------------------------------------------------------------------------
// 预览（cron 化设计 R7）：设置界面把规则串发给主进程，回「是否合法、报错、
// 人话摘要、归一后的表达式、接下来几次的运行时间」。纯函数、不读库、全程不抛错。
// ---------------------------------------------------------------------------

/** 预览入参（renderer 传来的对象形状；count 缺省 5、夹在 1–10；from 缺省取 now） */
export interface RecurrencePreviewInput {
  rule: string;
  count?: number;
  from?: number;
}

/** 预览结果：非法时 error 带人话、其余全空；合法空规则（不重复）全字段为空 */
export interface RecurrencePreview {
  valid: boolean;
  error: string | null;
  /** 与看板卡片同一句（describeRecurrence）；非法时为 null */
  summary: string | null;
  /** cron 族：归一后的 5 段（不含前缀）；间隔族与非法时为 null */
  expression: string | null;
  /** 毫秒时间戳；间隔族与非法时为 [] */
  nextRuns: number[];
}

/** 非法入参的兜底结果：error 带人话，其余字段全空 */
function previewFailure(error: string): RecurrencePreview {
  return { valid: false, error, summary: null, expression: null, nextRuns: [] };
}

/**
 * 循环规则预览（设计 R7）：`task:previewRecurrence` 通道的单点实现。判定顺序——
 * ① 入参不是对象（含 null / 数组）或 `rule` 不是字符串 → 「循环规则需为字符串」；
 * ② `validateRecurrenceRule` 不通过 → 透传它的人话报错；③ 通过且归一规则为
 * null（空白 = 不重复）→ 合法但全空；④ 间隔族（归一后 `every:` 开头）→ 只要
 * 摘要，没有表达式与运行时间列表；⑤ cron 族（含旧编码换算，归一后为
 * `cron:<5 段>`）→ 再给去掉前缀的表达式与接下来几次运行时间——from 取
 * `input.from`（是有限数时）否则 `now ?? Date.now()`，count 不是整数（含 NaN）
 * 时用 5，再夹到 1–10。返回对象的键恰好是 valid / error / summary /
 * expression / nextRuns 五个。
 */
export function previewRecurrence(input: unknown, now?: number): RecurrencePreview {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return previewFailure('循环规则需为字符串');
  }
  const { rule, from, count } = input as Record<string, unknown>;
  if (typeof rule !== 'string') return previewFailure('循环规则需为字符串');

  const validated = validateRecurrenceRule(rule);
  if (!validated.ok) return previewFailure(validated.error);
  if (validated.rule === null) {
    return { valid: true, error: null, summary: null, expression: null, nextRuns: [] };
  }

  // 间隔族只给摘要；cron 族（归一后必带 cron: 前缀）再给表达式与运行时间
  const normalized = validated.rule;
  const summary = describeRecurrence(normalized);
  if (normalized.startsWith('every:')) {
    return { valid: true, error: null, summary, expression: null, nextRuns: [] };
  }
  const fromValue = typeof from === 'number' && Number.isFinite(from) ? from : now ?? Date.now();
  const requested = typeof count === 'number' && Number.isInteger(count) ? count : 5;
  const countValue = Math.min(10, Math.max(1, requested));
  return {
    valid: true,
    error: null,
    summary,
    expression: normalized.slice('cron:'.length),
    nextRuns: nextRecurrenceRuns(normalized, fromValue, countValue),
  };
}
