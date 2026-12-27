// electron/src/main/task/human-answer-shared.ts
//
// 人工答复纯函数叶子（任务生命周期 v2）：HumanAnswerInput 载荷类型 + 【人工答复】
// 正文构造。从 human-answer-inject.ts 拆出（Task 14 循环依赖修复）——inject 模块
// 顶层依赖 router-bootstrap / stream-relay（重运行时网），而 lifecycle-runs 需要
// humanAnswerBody 构造正文：静态引 inject 会把重网拖进 starter→lifecycle-runs 链，
// 与 tools/catalog 顶层求值相遇即回指 task-tools 模块环（tests/agent/tools 全目录
// 加载即炸，2026-11-13 T11 引入）。本叶子零重依赖，两侧（lifecycle-runs 的
// setHumanAnswerDelivery 回调 / inject 模块自身）安全共用语汇。
import type { PermissionScope } from '../sandbox/permissions/types';

/** 答复消息正文上限（超长截尾——防把大段附言灌进会话历史） */
const BODY_MAX_CHARS = 500;

/** 人工答复载荷（Task 13 tool_gate / Task 14 request_human / Task 16 IPC 共用） */
export interface HumanAnswerInput {
  decision?: 'approve' | 'deny' | 'accept' | 'reject';
  text?: string;
  selected?: string[];
  completed?: boolean;
  reason?: string;
  scope?: PermissionScope;
}

const DECISION_TEXT: Record<NonNullable<HumanAnswerInput['decision']>, string> = {
  approve: '批准',
  deny: '拒绝',
  accept: '接受',
  reject: '驳回',
};

/**
 * 请求是否带过候选项（2026-11-30 问题卡自由作答）：决定「回答：…」要不要追加
 * 「（未采用候选项）」后缀——无选项的问题本来就没有候选项可「未采用」。
 * 畸形 JSON / 非数组 / 空数组一律按无选项处理（永不抛）。
 */
export function hasQuestionOptions(optionsJson: string | null): boolean {
  if (optionsJson === null || optionsJson === '') return false;
  try {
    const parsed: unknown = JSON.parse(optionsJson);
    return Array.isArray(parsed) && parsed.length > 0;
  } catch {
    return false;
  }
}

/**
 * 构造【人工答复】正文：结构化摘要（决定/已选/回答/附言/操作结果/理由），中文，
 * ≤500 字截尾。
 *
 * 2026-11-30（问题卡单选/多选与自由作答）：未选任何候选项、且不是 tool_gate 的
 * 决定 / manual_action 的操作确认时，用户写的就是**回答本身**——输出「回答：…」
 * 而不是「附言：…」，带过选项的再标「（未采用候选项）」。旧行为把用户自己的
 * 想法与预选选项并列，模型会照着选项执行（验收实录）。
 */
export function humanAnswerBody(
  title: string,
  answer: HumanAnswerInput,
  opts?: { hasOptions?: boolean },
): string {
  const parts: string[] = [`【人工答复】「${title}」`];
  if (answer.decision !== undefined) parts.push(`决定：${DECISION_TEXT[answer.decision]}`);
  if (answer.selected?.length) parts.push(`已选：${answer.selected.join('、')}`);
  const freeAnswer =
    answer.selected === undefined || answer.selected.length === 0
      ? (answer.text ?? '')
      : '';
  const isFreeAnswer =
    freeAnswer !== '' && answer.decision === undefined && answer.completed === undefined;
  if (isFreeAnswer) {
    parts.push(`回答：${freeAnswer}${opts?.hasOptions === true ? '（未采用候选项）' : ''}`);
  } else if (answer.text) {
    parts.push(`附言：${answer.text}`);
  }
  if (answer.completed !== undefined) parts.push(`操作结果：${answer.completed ? '已完成' : '未完成'}`);
  if (answer.reason) parts.push(`理由：${answer.reason}`);
  const body = parts.join('\n');
  return body.length > BODY_MAX_CHARS ? body.slice(0, BODY_MAX_CHARS) : body;
}
