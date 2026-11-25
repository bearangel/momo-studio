// electron/tests/agent/prompt-hints-dispatch.test.ts
//
// 队长派发提示词的退役回归锁（设计 2026-11-24 §6.9 + prompt 锁 §11-10）：
// 后台派发族（dispatch_bg / dispatch_gather）与「自动送达」「不必驻留」教学已从
// formatDispatchHint 撤下，替换为「回合纪律」一次性回合教育。禁词清单是负断言，
// 「回合纪律」与 wait_chains(taskIds) 是正断言——只做包含性断言，不断言整段全文。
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

describe('formatDispatchHint 派发提示退役回归锁（§6.9 / prompt 锁）', () => {
  it('派发提示不再出现后台派发与自动送达', () => {
    const hint = formatDispatchHint(leaderConfig());
    for (const banned of ['dispatch_bg', 'dispatch_gather', '自动送达', '不必驻留']) {
      expect(hint).not.toContain(banned);
    }
    expect(hint).toContain('回合纪律');
    expect(hint).toContain('wait_chains(taskIds)');
  });

  it('§6.9 只整段替换编排教学：拆分原则与长任务自身管理两节原样保留（逐行内容锁，P4 测试补强⑪）', () => {
    const hint = formatDispatchHint(leaderConfig());
    expect(hint).toContain('拆分原则');
    expect(hint).toContain('长任务自身管理');
    // 两节逐行锁定（措辞漂移即红）：§6.9 只替换了编排教学节，这两节是保留面
    // ——标题在场不等于内容未动，逐行锁防后续 prompt 改写顺手漂移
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
