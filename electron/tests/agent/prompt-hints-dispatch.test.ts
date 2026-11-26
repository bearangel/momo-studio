// electron/tests/agent/prompt-hints-dispatch.test.ts
//
// 队长派发提示词的退役回归锁（设计 2026-11-24 §6.9 + 2026-11-26 §6.10 + prompt 锁 §11-10）：
// 后台派发族（dispatch_bg / dispatch_gather）与「自动送达」「不必驻留」教学已从
// formatDispatchHint 撤下；阻塞回合模型（「留在本回合内等齐」「回合结束守卫」
// 「稍后再送不存在」）也已退役（Task 8，2026-11-26 §6.10）——两节替换为
// 「派发工具 / 工作方式」不等待口径。禁词清单是负断言，「工作方式」与
// wait_chains(taskIds) 是正断言——只做包含性断言，不断言整段全文。
import { describe, it, expect } from 'vitest';
import { formatDispatchHint } from '../../src/main/agent/prompt-hints';
import type { RuntimeConfig } from '../../src/main/agent/runtime-config';

/** 多成员会话 leader + 非空 subAgents 的 RuntimeConfig（formatDispatchHint 注入前提） */
function leaderConfig(): RuntimeConfig {
  return {
    agentAssignmentId: 'inst-bot',
    agentUserId: '@bot:localhost',
    systemPrompt: 'You are a test bot.',
    modelName: 'test-model',
    llmApiKey: 'test-key',
    workspaceDir: '/tmp/test',
    workspaceId: 'ws-1',
    role: 'main',
    subAgents: [{ slug: 'coder', assignmentId: 'a1', description: '编码' }],
    skills: [],
    mcpNames: [],
    allowedTools: [],
    deniedTools: [],
    isLeader: true,
    devMode: false,
    maxToolCalls: 10,
    contextWindow: 0,
    outputTokens: 0,
  };
}

describe('formatDispatchHint 派发提示退役回归锁（§6.9/§6.10 / prompt 锁）', () => {
  it('派发指引：不等待口径，含安静收工与被提醒后的出口', () => {
    const hint = formatDispatchHint(leaderConfig());
    expect(hint).toContain('派出后立即返回任务号，不占用你的回合');
    expect(hint).toContain('结果齐了系统会把你叫起来接着做');
    expect(hint).toContain('可以直接结束，不写任何内容');
    expect(hint).toContain('系统会把这些事项转给用户');
    // AL-R24（设计 §6.10 补记）：代问教学补回——机制未退役，只是 §6.10 替换文本漏带
    expect(hint).toContain('用 request_human(kind="question"');
    expect(hint).toContain('relatedTaskId=该链');
    expect(hint).not.toContain('必须留在本回合内等齐');
    expect(hint).not.toContain('不得结束回合');
    expect(hint).not.toContain('回合结束守卫');
  });

  it('派发提示不再出现后台派发与自动送达', () => {
    const hint = formatDispatchHint(leaderConfig());
    for (const banned of ['dispatch_bg', 'dispatch_gather', '自动送达', '不必驻留']) {
      expect(hint).not.toContain(banned);
    }
    expect(hint).toContain('工作方式');
    expect(hint).toContain('wait_chains(taskIds)');
  });

  it('§6.10 只整段替换编排与纪律教学：拆分原则与长任务自身管理两节原样保留（逐行内容锁，P4 测试补强⑪）', () => {
    const hint = formatDispatchHint(leaderConfig());
    expect(hint).toContain('拆分原则');
    expect(hint).toContain('长任务自身管理');
    // 两节逐行锁定（措辞漂移即红）：§6.9/§6.10 只替换了编排教学与回合纪律两节，
    // 这两节是保留面——标题在场不等于内容未动，逐行锁防后续 prompt 改写顺手漂移
    expect(hint).toContain('1. **当前任务**涉及 ≥3 个文件、多个模块、或含可并行子任务时，优先 dispatch 给合适的子 agent');
    expect(hint).toContain('2. 每个子任务描述清晰、自包含（不要让子 agent 猜测上下文）');
    expect(hint).toContain('3. 子 agent 完成后会有回执，PM 整合结果再回复用户');
    expect(hint).toContain('4. 简单请求（<3 文件 / 单步）直接完成，不要为拆分而拆分');
    expect(hint).toContain('5. 子任务相互独立时，在**同一次回复中连续发出多个 dispatch 工具调用**并行执行，不要拆到多轮（多轮 = 串行等待）');
    expect(hint).toContain('- 多轮对话累积时调 `compact` 工具压缩上下文（结构化摘要由系统生成，无需你撰写总结）');
    expect(hint).toContain('- 单段回复超 ~3KB 时调 `task_complete` 分段持久化（最多 5 段）');
    expect(hint).toContain('- 大文件用 `read_file` 的 offset/limit 分页读取（默认 2000 行/次）');
  });
});
