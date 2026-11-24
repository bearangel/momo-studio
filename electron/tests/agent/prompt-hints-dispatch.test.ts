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

  it('§6.9 只整段替换编排教学：拆分原则与长任务自身管理两节原样保留', () => {
    const hint = formatDispatchHint(leaderConfig());
    expect(hint).toContain('拆分原则');
    expect(hint).toContain('长任务自身管理');
  });
});
