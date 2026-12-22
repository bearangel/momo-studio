// electron/src/main/agent/builtin-tools.ts
//
// 残余的 LLM 工具声明工具——非真正的「工具调用」，只是给 LLM 看的能力占位。
// 真正的工具实现（read_file / write_file / list_files）已在 v1.5 拆分到
// tools/file-tools.ts（Task 4）+ 通过 tools/index.ts 注册中心接入（Task 5）；
// 本文件只保留与 runtime 元数据强耦合的两类工具声明：
//
//   - getVirtualToolDefs：渐进式披露的 loadSkill / readResource 虚拟工具。
//     执行由 runtime-entry 内联处理（不经过 ToolModule 路由——Skill 索引已在 ctx.systemPrompt，
//     SkillRegistry 直接由 runtime-entry 调用 loadFull/loadResource）。
//   - getDispatchToolDefs：主 agent 给每个 sub agent 注册 dispatch:<slug> 工具。
//     执行也由 runtime-entry 内联处理（发 dispatch 消息 → 等 task_reply）。
//   - getOrchestrationToolDefs：编排工具面（dispatch_followup / wait_chains 两个
//     静态工具）。声明在此，执行体在 dispatch-wait.ts，路由同 runtime-entry。
//   - getBuiltinLoopToolDefs：task_complete 主动分段 / compact 上下文压缩两个
//     chat loop 内联工具的声明（执行逻辑在 runChatLoop 工具循环顶部，不走 ToolModule）。
//
//   Task 4 留下的 re-export shim 已在 Task 5 移除——getBuiltinToolDefs/executeBuiltinTool
//   已从 runtime-entry.ts 删除，此文件恢复精简声明。

import type { LLMToolDef } from './llm-provider';
import { SkillRegistry } from '../skill/registry';

/**
 * 子 agent 引用（仅主 agent 的 config 携带）。
 * 主 agent 据此为每个归属的 sub agent 构建一个 `dispatch:<slug>` 工具。
 */
export interface SubAgentRef {
  slug: string;
  /** 子 agent 的 assignmentId（dispatch 消息 dispatch_to 字段的值，v2 Task 10 起直接作 runners key） */
  assignmentId: string;
  /**
   * 子 agent 展示名（agent_definitions.name，P2-2 2026-10-15）：dispatch chip/
   * 在途面板显示用。可缺省（旧快照/测试构造）——消费方回退 slug。
   */
  name?: string;
  description: string;
}

/**
 * 已安装 skill 引用（runtime config 携带）。
 * 子进程启动时据此把各 skill 注册到 SkillRegistry（渐进式披露的三层都需要）。
 */
export interface RuntimeSkillRef {
  /** skill slug（SkillRegistry 的 key，loadSkill 工具入参） */
  slug: string;
  /** skill 包在磁盘上的绝对路径（须含 SKILL.md） */
  cachePath: string;
}

/**
 * 渐进式披露虚拟工具定义（loadSkill / readResource）。
 * 仅当 registry 已注册至少一个 skill 时返回，避免向 LLM 暴露必然失败的虚拟工具。
 *
 * 这两个工具的「执行」没有真正的副作用——loadSkill 返回技能目录头部（目录 + 附带文件
 * 清单）与 SKILL.md 正文（Layer 2），readResource 返回资源文件文本（Layer 3；path 是目录时
 * 返回一层清单，二进制只返回大小与绝对路径）——具体执行在
 * runtime-entry 的 executeTool 路由。
 */
export function getVirtualToolDefs(skillRegistry: SkillRegistry): LLMToolDef[] {
  if (skillRegistry.list().length === 0) return [];
  return [
    {
      name: 'loadSkill',
      description:
        '加载指定技能的完整指令到上下文。当任务匹配某技能描述时调用。返回内容开头给出技能目录的绝对路径与附带文件清单。',
      inputSchema: {
        type: 'object',
        properties: { name: { type: 'string', description: '技能名（slug）' } },
        required: ['name'],
      },
    },
    {
      name: 'readResource',
      description:
        '读取技能自带的资源文件。path 是相对技能目录的路径；path 是目录时返回该目录的一层清单。二进制文件只返回大小与绝对路径。',
      inputSchema: {
        type: 'object',
        properties: {
          skill: { type: 'string', description: '技能名（slug）' },
          path: { type: 'string', description: '资源文件相对技能目录的路径' },
        },
        required: ['skill', 'path'],
      },
    },
  ];
}

/**
 * 为主 agent 构建 dispatch:<slug> 工具定义——每个归属的 sub agent 一个。
 * 仅主 agent 调用。执行时构建 dispatch 消息发出（派出即返回——2026-11-26 §6.2，
 * 不等待 task_reply），子 agent 的结果由系统随后自动送回主 agent。
 */
export function getDispatchToolDefs(subAgents: SubAgentRef[]): LLMToolDef[] {
  return subAgents.map((sub) => ({
    name: `dispatch:${sub.slug}`,
    // Task 8（2026-11-26 §6.10）：不等待口径——派出即返回，结果由系统自动通知
    description: `${sub.description || `调度子 agent: ${sub.slug}`}。派出后立即返回，结果到达后系统会自动通知你。`,
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: '分配给该子 agent 的任务描述' },
        title: { type: 'string', description: '泳道与看板短标题；缺省截取简报前 80 字' },
      },
      required: ['task'],
    },
  }));
}

/**
 * 编排工具定义（设计 2026-11-24 §6.1 / 2026-11-26 §6.10）：后台派发族（dispatch_bg /
 * dispatch_gather / dispatch_status / dispatch_cancel）已退役，队长工具面只保留
 * 两个静态工具，与 getDispatchToolDefs 同门注入（sessionSubs 非空的多成员会话
 * leader），执行体在 dispatch-wait.ts，路由在 runtime-entry doExecuteTool。
 *   - dispatch_followup：对已有链追问 / 下达裁决 / 返工要求（发出后立即返回）。
 *   - wait_chains：可选——想在本次回复里等到结果再继续时阻塞等待。
 * 描述采用设计 §6.10 的不等待口径（工具签名已在 name/schema）。
 */
export function getOrchestrationToolDefs(subAgents: SubAgentRef[]): LLMToolDef[] {
  void subAgents;
  return [
    {
      name: 'dispatch_followup',
      description: '对已有链追问、下达裁决或返工要求。发出后立即返回；回复到达后系统会自动通知你。',
      inputSchema: {
        type: 'object',
        properties: {
          taskId: { type: 'string', description: '此前 dispatch 返回的任务链 taskId' },
          question: { type: 'string', description: '追问内容' },
        },
        required: ['taskId', 'question'],
      },
    },
    {
      name: 'wait_chains',
      description:
        '可选。在本次回复里阻塞等待指定链的结果；已出结果的链立即返回。',
      inputSchema: {
        type: 'object',
        properties: {
          taskIds: {
            type: 'array',
            items: { type: 'string' },
            description: '要等待的任务链 taskId 列表（取自被中断等待回填的 pendingChains，或叫起正文里「仍在执行」列出的链，最多 8 条）',
          },
        },
        required: ['taskIds'],
      },
    },
  ];
}

/**
 * chat loop 内联处理的两个内置工具声明（Task 13 自 runtime-entry.ts 迁出）：
 *   - task_complete：LLM 主动分段——把当前累积文本作为一段持久化后继续输出，
 *     防长回复触发 PDU 截断丢失 thinking/tool_calls（最多 5 段）。
 *   - compact：harness 化压缩触发器（压缩改造 spec §6.1）——LLM 不再撰写摘要，
 *     结构化摘要由主进程 CompactionService 专用链路生成；本工具仅声明动机
 *     （可选 note，仅入审计），执行体在 runtime-entry compact 分支（尾部保留 +
 *     IPC 摘要 + 双态续行）。
 */
export function getBuiltinLoopToolDefs(): LLMToolDef[] {
  return [
    {
      name: 'reply_segment',
      description: '长回复分段：把当前累积文本作为一段消息持久化，然后继续输出下一段。当回复超过约 3KB 或需要分阶段呈现时调用，避免长回复触发 PDU 截断丢失 thinking/tool_calls。最多 5 段。',
      inputSchema: {
        type: 'object',
        properties: {
          summary: {
            type: 'string',
            description: '本段内容（写入消息 body）',
          },
          nextStep: {
            type: 'string',
            description: '下一段的内容提示（仅用于分段连贯性，不是新任务授权；可选）',
          },
        },
        required: ['summary'],
      },
    },
    {
      name: 'compact',
      description:
        '触发系统级上下文压缩：由专用链路生成结构化摘要（目标/工作状态/下一步等固定节），无需你撰写总结。' +
        '压缩会保留最近若干轮原文。当用户明确要求压缩、或你判断上下文过长影响工作质量时调用。',
      inputSchema: {
        type: 'object',
        properties: {
          note: { type: 'string', description: '压缩动机备注（可选，仅入审计）' },
        },
      },
    },
  ];
}
