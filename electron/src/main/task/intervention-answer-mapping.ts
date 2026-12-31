// electron/src/main/task/intervention-answer-mapping.ts
//
// 人工答复 → 线上 answer 段的映射叶子（终审修复 A4 / A7 从 ipc/index.ts 抽出）：
//   - toInterventionAnswer：HumanAnswerInput → InterventionAnswerWire 收敛映射
//     （协议 1.16 的 answer 段单源——任务键 task.answer 与会话键 session.answer
//     两条转发器共用）。
//   - buildSessionAnswerReq：会话键转发入参 → session.answer 请求载荷的纯构造
//     （A7：载荷字段只在此一处拼装，防 sessionId / interventionId 位置互换类漂移，
//     tests/hub/origin-answer-routing.test.ts 的断言把两个键的位置钉死）。
//
// 叶子纪律：只 import 类型（HumanAnswerInput / SessionAnswerReq /
// InterventionAnswerWire），零运行时依赖——ipc/index.ts（re-export 保持既有导入面）
// 与 task/human.ipc.handlers.ts（A4 的人话预检要算线上 text 长度）都能安全引用，
// 不新增任何导入环（本模块不在任何环上）。
import type { HumanAnswerInput } from './human-answer-shared';
import type { InterventionAnswerWire, SessionAnswerReq } from '../hub/session-wire';

/**
 * HumanAnswerInput → InterventionAnswerWire 收敛映射（协议 1.16 的 answer 段单源）
 * ——任务键 task.answer 与会话键 session.answer 两条转发器共用：
 *   - decision：'deny' | 'reject' → 'deny'，其余已定义值 → 'approve'（既有行为）；
 *   - reason 非空并入 text（换行拼接——既有行为）；
 *   - scope（代答粒度，仅 tool_gate 有意义，设计 §6.3）：只在四个字面量内才带，
 *     'bogus' 等异形值丢键不报错——hub 与子节点两道解析白名单同口径；缺省不带键。
 * 导出面：ipc/index.ts re-export（既有测试的导入路径不变），human.ipc.handlers.ts
 * 的代答预检（A4）直调它取线上 text 长度。
 */
export function toInterventionAnswer(answer: HumanAnswerInput): InterventionAnswerWire {
  const decision =
    answer.decision === 'deny' || answer.decision === 'reject'
      ? 'deny'
      : answer.decision !== undefined
        ? 'approve'
        : undefined;
  const text =
    answer.reason !== undefined && answer.reason !== ''
      ? [answer.text, answer.reason].filter((s) => s !== undefined && s !== '').join('\n')
      : answer.text;
  const scope =
    answer.scope === 'once' ||
    answer.scope === 'session' ||
    answer.scope === 'workspace' ||
    answer.scope === 'forever'
      ? answer.scope
      : undefined;
  return {
    ...(decision !== undefined ? { decision } : {}),
    ...(text !== undefined && text !== '' ? { text } : {}),
    ...(answer.selected !== undefined ? { selected: answer.selected } : {}),
    ...(answer.completed !== undefined ? { completed: answer.completed } : {}),
    ...(scope !== undefined ? { scope } : {}),
  };
}

/** 会话键代答转发入参（human.ipc.handlers 的 SessionAnswerForwardInput 的窄投影——
 *  结构等价，叶子不 import 那个模块） */
export interface SessionAnswerReqInput {
  groupId: string;
  /** 所有者节点 id（绑定行 node_id——hub 按 targetNodeId 鉴权） */
  targetNodeId: string;
  /** 对端会话 id（镜像行 remote_session_ref → session.answer 的 sessionId） */
  remoteSessionRef: string;
  /** 对端 interventionId（镜像行 remote_id） */
  remoteId: string;
  answer: HumanAnswerInput;
}

/**
 * 会话键转发入参 → session.answer 请求载荷（终审修复 A7）：线上载荷的字段拼装
 * 收到这一处纯函数——groupId / targetNodeId / sessionId（= remoteSessionRef）/
 * interventionId（= remoteId）/ answer 五个键各归各位，位置互换类笔误由
 * origin-answer-routing.test.ts 的断言把守（sessionId 收对端会话 id、
 * interventionId 收对端 interventionId，两者不可互换）。
 */
export function buildSessionAnswerReq(input: SessionAnswerReqInput): SessionAnswerReq {
  return {
    groupId: input.groupId,
    targetNodeId: input.targetNodeId,
    sessionId: input.remoteSessionRef,
    interventionId: input.remoteId,
    answer: toInterventionAnswer(input.answer),
  };
}
