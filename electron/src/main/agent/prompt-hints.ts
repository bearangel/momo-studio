// electron/src/main/agent/prompt-hints.ts
//
// system prompt 动态注入段构造器（Task 13 自 runtime-entry.ts 迁出）。
// 追加在基础 system prompt 之后：工具预算 / PM 任务拆分教学 / task 上下文 / 用户插话回应轮指令。

import type { RuntimeConfig } from './runtime-config';
import type { TaskContext } from '../memory';
import { getTodosForSession } from './tools/todo-tools';

/**
 * 格式化预算提示，注入 system prompt 末尾。
 * -1（无限）→ 不提示；0 → 禁用；N → 提示上限。
 */
export function formatBudgetHint(maxToolCalls: number): string {
  if (maxToolCalls === -1) return '';
  if (maxToolCalls === 0) return '\n\n## 工具调用预算\n本任务禁止使用任何工具。';
  return `\n\n## 工具调用预算\n本任务工具调用上限：${maxToolCalls} 次（所有参与 agent 共享此预算）。请合理规划工具使用。`;
}

/**
 * 当前时间注入（F13：实测会话中模型把年份写成 2025、并把错误日期写进持久化记忆）。
 * 每回合注入一次（staticSystem 组装时刻），模型涉及时空表述时以此为准。
 */
export function formatClockHint(now: Date): string {
  const pad = (n: number): string => n.toString().padStart(2, '0');
  const weekdays = ['日', '一', '二', '三', '四', '五', '六'] as const;
  return (
    `\n\n## 当前时间\n现在是 ${now.getFullYear()} 年 ${now.getMonth() + 1} 月 ${now.getDate()} 日` +
    `（星期${weekdays[now.getDay()]}）${pad(now.getHours())}:${pad(now.getMinutes())}。` +
    '回答与产出文档中涉及日期时间时以此为准，禁止凭记忆推断年份或日期。'
  );
}

/**
 * workspace 卫生约定（F8）：一次性产物与正式交付物的落盘边界。
 * 实测（2026-09-18）：测试产物直接写进真实项目根（docs/、scripts/、todos/），
 * 并行子 agent 仅靠 PM 人工分配路径避冲突。约定 scratch 根目录，全部 agent 注入。
 */
export function formatWorkspaceHygieneHint(): string {
  return (
    '\n\n## 工作区卫生约定\n' +
    '- 一次性/测试/演示产物（标记文件、验证脚本、临时清单）一律写入 .momo-scratch/<任务名>/ 子目录，不要写入项目正式目录\n' +
    '- 正式交付物（用户要求的功能代码、文档）才写入项目目录；.momo-scratch/ 下的内容不视为交付物'
  );
}

/**
 * 为多成员会话 leader（会话快照判定 + 有 subAgents）注入任务拆分教学 prompt。
 * 教 LLM 在以下场景主动 dispatch 给 sub agent：
 *   - 任务涉及多文件 / 多模块（>3 文件）
 *   - 任务可并行（多个独立子任务）
 *   - 任务超出单一 agent 上下文承受（大 review / 大型实现）
 *
 * 子 agent 列表注入让 LLM 知道可用资源和擅长领域。
 * 非 leader / 无 subAgents → 返回空字符串（不影响普通 agent）。
 * v25 Task 10：判定条件自 role==='main' 切会话快照（config.isLeader，spec §4.7）。
 * turn-mandate Task 2（spec §5.6 #7）：拆分原则限定「当前任务」语境，去掉
 * 「不要全部自己做」类无条件前进指令；简单请求直接完成，不要为拆分而拆分。
 */
export function formatDispatchHint(config: RuntimeConfig): string {
  if (!config.isLeader || config.subAgents.length === 0) return '';
  const subList = config.subAgents
    .map((s) => `- dispatch:${s.slug} — ${s.description}`)
    .join('\n');
  return `\n\n## 任务拆分指南（PM 角色）
你是主 agent（PM），有以下子 agent 可委派：
${subList}

**拆分原则（限当前任务）**：
1. **当前任务**涉及 ≥3 个文件、多个模块、或含可并行子任务时，优先 dispatch 给合适的子 agent
2. 每个子任务描述清晰、自包含（不要让子 agent 猜测上下文）
3. 子 agent 完成后会有回执，PM 整合结果再回复用户
4. 简单请求（<3 文件 / 单步）直接完成，不要为拆分而拆分
5. 子任务相互独立时，在**同一次回复中连续发出多个 dispatch 工具调用**并行执行，不要拆到多轮（多轮 = 串行等待）

**派发工具**：
- dispatch:<slug>：派出后立即返回任务号，不占用你的回合。子 agent 的结果回来后系统会自动通知你。
- dispatch_followup(taskId, question)：对已有链追问、下达裁决或返工要求，同样立即返回；回复到达后自动通知你。
- wait_chains(taskIds)：可选。如果你想在本次回复里等到结果再继续，用它阻塞等待；已出结果的链立即返回。

**工作方式**：
- 派出子 agent 后你可以继续做自己的部分，也可以随时再派；是否停下来等结果由你判断。
- 你可以在子 agent 还在运行时结束回复——结果齐了系统会把你叫起来接着做。
- 被叫起时如果还有别的子 agent 在跑、而你此刻没有要对用户说的话，可以直接结束，不写任何内容；下一次会再叫你。
- 被提醒后如果仍不处理（例如需要用户先决定），如实说明后结束；系统会把这些事项转给用户。
- 子 agent 请求裁决而这件事该由用户决定时：用 request_human(kind="question", title, prompt, relatedTaskId=该链) 代问用户并登记问题包——登记后该链转为等用户，周期可以正常收口；用户的答复到达后，用 dispatch_followup(taskId, 答复) 把决定下达给该链。
- 子 agent 交回的结果由你判断是否可用：需要返工或追问，用 dispatch_followup(taskId, …)；回复到达后自动通知你。
- 回执状态为 cancelled 表示这条链已被停止（用户主动停止、取消或暂停，或运行时被系统重启）：按回执正文如实告知用户，不要重新派发。
- 用户在你工作时发来的补充会直接进入你当前的工作：按补充调整，不要对在途的工作重新派发。
- 子 agent 每分钟上报心跳；静默超过 3 分钟会被判无响应并以失败返回。如实向用户说明，确需该结果可重新 dispatch。
- 回执里的 toolCallsUsed 是系统客观计数，统计子 agent 工具用量以它为准。
- 委派测试 / 演示类任务时，在任务描述中指定产出目录为 .momo-scratch/<任务名>/，并行子 agent 各用各的子目录。

**长任务自身管理**：
- 多轮对话累积时调 \`compact\` 工具压缩上下文（结构化摘要由系统生成，无需你撰写总结）
- 单段回复超 ~3KB 时调 \`task_complete\` 分段持久化（最多 5 段）
- 大文件用 \`read_file\` 的 offset/limit 分页读取（默认 2000 行/次）`;
}

/**
 * v2（B 子系统 Task B11）：把 TaskContext 格式化为注入 system prompt 的中文提示。
 *
 * 携带 task 元信息（id/title/description）+ 已完成进度（关键事件摘要）+ 已改动文件。
 * agent 据此感知自己在执行哪个任务、已完成哪些步骤、改了哪些文件——避免重复劳动。
 */
export function formatTaskHint(ctx: TaskContext): string {
  const eventsBlock =
    ctx.events.length > 0
      ? `\n已完成进度:\n${ctx.events.map((e) => `- ${e.summary}`).join('\n')}`
      : '';
  const artifactsBlock =
    ctx.artifacts.length > 0
      ? `\n已改动的文件:\n${ctx.artifacts.map((a) => `- ${a.action}: ${a.path}`).join('\n')}`
      : '';
  return `\n\n[任务上下文] 你正在执行任务 #${ctx.task.id}: ${ctx.task.title}
描述: ${ctx.task.description}${eventsBlock}${artifactsBlock}`;
}

/**
 * Turn mandate 尾段（spec §2）：本轮用户授权的结构化呈现。
 * 每轮重写 messages[0] 时调用——「中途补充」与「未完成项」保持实时。
 * 未完成项只列 source=user 且非 completed 的条目（agent 自发项不进授权节）。
 */
export function buildMandateHint(opts: {
  userBody: string;
  steers: string[];
  streamSessionId: string;
}): string {
  const pending = getTodosForSession(opts.streamSessionId).filter(
    (t) => t.status !== 'completed' && t.source === 'user',
  );
  const lines: string[] = ['## 本轮用户授权（mandate）'];
  lines.push(`- 用户消息：「${opts.userBody}」`);
  if (opts.steers.length > 0) {
    lines.push(`- 中途补充：${opts.steers.map((s) => `「${s}」`).join(' ')}`);
  }
  lines.push(
    pending.length > 0
      ? `- 用户请求的未完成项（状态由你的 todowrite 记录维护，可能滞后于实际进度）：\n${pending
          .map((t) =>
            t.status === 'in_progress'
              ? `  - [进行中] ${t.subject}——你已着手；若实际已完成，先用 todowrite 标记 completed，切勿重做`
              : `  - [未开始] ${t.subject}`,
          )
          .join('\n')}`
      : '- 用户请求的未完成项：无',
  );
  lines.push(
    '约束：以上是你本轮被授权完成的工作范围。「agent 备忘」类信息（你自己想到的可选方向）' +
      '不属于授权——除非用户在本轮明确要求，否则勿据此发起新工作；需要时先向用户提出。' +
      '中途补充与原始消息同等授权效力，可扩大、修改、撤销原授权；收到改变方向或要求停止的' +
      '补充时，必须先用 todowrite 同步更新 user-source 待办项，然后再继续。' +
      '未完成项列表只是你自己维护的状态记录，不代表新的用户请求：工作已实际完成时，' +
      '先用 todowrite 修正状态再输出总结结束本轮；严禁仅因列表未更新而重复执行已完成的工作或开启新一轮。',
  );
  return `\n\n${lines.join('\n')}`;
}

/**
 * 用户插话回应轮指令（设计 2026-12-16-user-interjection-response「回应轮指令」一节）。
 * chat loop 的 drain 读到带回应义务的用户插话后，下一次 LLM 请求不带工具——本段
 * 追加在 system 消息的 mandate 段之后，指示模型只用正文回应插话、下一轮再继续原任务。
 * 返回值与设计稿引用块逐字相等（不含段落分隔，由调用点在 mandate 段后补 `\n\n`）。
 */
export function buildSteerRespondHint(): string {
  return (
    '【用户插话】用户在你执行任务期间发来了消息（见对话中最近的 [用户中途补充]）。' +
    '本轮不提供工具：请直接用正文回应——是问题就回答，是指令或补充就用一两句话确认你的理解和接下来的做法（不认同就说明理由）。' +
    '不要总结整个任务，不要宣布任务完成；下一轮恢复工具后继续原任务。' +
    '只依据已掌握的信息作答，不确定的地方直说，并说明你接下来会核实。'
  );
}
