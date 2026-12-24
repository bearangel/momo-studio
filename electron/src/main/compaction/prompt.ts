// electron/src/main/compaction/prompt.ts
//
// 结构化摘要模板（spec §4.1，opencode 式中文化；2026-12-10 拆 system + user）：
//   - 五节固定模板：目标 / 重要细节 / 工作状态（已完成·进行中·阻塞）/ 下一步 / 相关文件
//   - 规则四条：terse 要点、保留精确路径/符号/命令/错误串、保留已加载技能与
//     仍生效的流程约束（C1）、勿提及摘要过程本身
//   - prior 滚动合并：<prior-summary> 包裹 + 合并指令三句（冲突以对话为准 /
//     完成项搬家 / 用户指令与决策必须携带）
//
// 为什么拆两条消息：内网 WorkBuddy/CodeBuddy 系网关要求 messages 首条必须是
// system（否则 400/11128），而原实现把全部内容塞进一条 user 消息。固定指令、
// 模板、规则、合并指令进 system；对话与 prior 摘要（数据）进 user。
//
// 纯函数：零 DB/IPC 副作用；调用方负责把已序列化 conversation 字符串与
// prior 摘要传入。失败/空响应由上游 llm.chat 的失败路径处理。

import type { LLMMessage } from '../agent/llm-provider';

/** prior 合并指令——三句固定措辞（spec §4.1 逐字） */
const PRIOR_MERGE_INSTRUCTIONS = [
  '冲突以对话为准。',
  '已完成项从对话中搬家到「已完成」。',
  '用户指令与决策必须从 prior 摘要与对话中全部携带到新摘要，不得遗漏。',
] as const;

/** 五节模板骨架——空节填「(无)」避免 LLM 凭空补内容 */
const SECTION_SKELETON = `## 目标
(无)

## 重要细节
(无)

## 工作状态

### 已完成
(无)

### 进行中
(无)

### 阻塞
(无)

## 下一步
(无)

## 相关文件
(无)`;

/** 规则四条（spec §4.1 + 2026-12-24 设计 §5.1 C1） */
const RULES_BLOCK = [
  '## 写作规则',
  '- 使用 terse 要点列表；禁止长段落。',
  '- 必须保留精确文件路径、函数符号、命令、错误串——便于后续回合直接复用。',
  '- 若对话中加载过技能（形如 `<skill name="…">` 的块）或出现仍需生效的流程规范 / 检查清单，必须保留其名称与关键约束、步骤（完整指令可由模型调用 loadSkill 重新加载）。',
  '- **勿提及摘要过程本身**（不要写「压缩了对话」「以下是基于历史」之类元信息）。',
].join('\n');

/**
 * 构造压缩 LLM 请求消息。
 *
 * - 恒返回 [system, user] 两条：首条 system 是内网网关的硬约束
 * - system：助手身份 + 五节模板 + 写作规则 +（有 prior 时）滚动合并三句
 * - user：<conversation> 包裹的对话；有 prior 时先放 <prior-summary>
 *
 * @param input.conversation 序列化好的对话（serializeMessages 产出）
 * @param input.previousSummary 上次压缩产出的结构化摘要；空/undefined 视为无 prior
 */
export function buildCompactionMessages(input: {
  conversation: string;
  previousSummary?: string;
}): LLMMessage[] {
  const { conversation, previousSummary } = input;
  const hasPrior = typeof previousSummary === 'string' && previousSummary.length > 0;

  const systemParts: string[] = ['你是结构化对话摘要助手。', ''];
  if (hasPrior) {
    systemParts.push(
      '下面是已有的摘要与新的对话片段，请滚动合并：',
      '',
      ...PRIOR_MERGE_INSTRUCTIONS,
      '',
    );
  }
  systemParts.push(
    '请按下方五节模板输出摘要：',
    '',
    SECTION_SKELETON,
    '',
    RULES_BLOCK,
  );

  const userParts: string[] = [];
  if (hasPrior) {
    userParts.push('<prior-summary>', previousSummary, '</prior-summary>', '');
  }
  userParts.push(
    '请基于以下对话生成结构化摘要。',
    '',
    '<conversation>',
    conversation,
    '</conversation>',
  );

  return [
    { role: 'system', content: systemParts.join('\n') },
    { role: 'user', content: userParts.join('\n') },
  ];
}
