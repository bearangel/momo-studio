// electron/tests/compaction/prompt.test.ts
//
// 验证结构化摘要模板（spec §4.1，2026-12-10 起拆 system + user）：
//   - 恒返回 [system, user] 两条消息（内网网关要求首条必须是 system）
//   - system：五节模板 + terse 规则 + 保留精确标识符规则 + 保留技能与流程约束规则
//     + 勿提及摘要过程规则 +（有 prior 时）滚动合并三句
//   - user：<conversation> 包裹 +（有 prior 时）<prior-summary> 包裹
//
// 保真度要点：
//   - 五节顺序固定（目标 → 重要细节 → 工作状态 → 下一步 → 相关文件）
//   - 「勿提及」是硬规则而非建议——压缩产出的摘要绝对不应被 agent
//     当作「我刚才压缩了对话」类的元信息二次泄露到上下文
//   - prior 合并指令含「冲突以对话为准」「完成项搬家」「用户指令与决策必须携带」三句话（spec §4.1 逐字）

import { describe, it, expect } from 'vitest';
import { buildCompactionMessages } from '../../src/main/compaction/prompt';

/** 把 messages 拆成便于断言的三份文本 */
function parts(input: { conversation: string; previousSummary?: string }): {
  messages: Array<{ role: string; content: string }>;
  system: string;
  user: string;
  all: string;
} {
  const messages = buildCompactionMessages(input);
  const system = messages.find((m) => m.role === 'system')?.content ?? '';
  const user = messages.find((m) => m.role === 'user')?.content ?? '';
  return { messages, system, user, all: messages.map((m) => m.content).join('\n\n') };
}

describe('buildCompactionMessages - 消息结构（首条必须 system）', () => {
  it('恒返回两条消息：system 在前、user 在后', () => {
    const { messages } = parts({ conversation: '用户: 你好' });
    expect(messages).toHaveLength(2);
    expect(messages[0]!.role).toBe('system');
    expect(messages[1]!.role).toBe('user');
  });

  it('system 承载助手身份与模板，user 承载对话原文', () => {
    const { system, user } = parts({ conversation: '用户: 你好\n助手: 你好' });
    expect(system).toContain('你是结构化对话摘要助手');
    expect(user).toMatch(/<conversation>/);
    expect(user).toMatch(/<\/conversation>/);
    expect(user).toContain('用户: 你好');
  });
});

describe('buildCompactionMessages - 无 prior 模式（spec §4.1）', () => {
  it('system 包含五节模板全名（目标 / 重要细节 / 工作状态 / 下一步 / 相关文件）', () => {
    const { system } = parts({ conversation: '...' });
    expect(system).toContain('## 目标');
    expect(system).toContain('## 重要细节');
    expect(system).toContain('## 工作状态');
    expect(system).toContain('## 下一步');
    expect(system).toContain('## 相关文件');
  });

  it('「工作状态」节内含三子节（已完成 / 进行中 / 阻塞）', () => {
    const { system } = parts({ conversation: '...' });
    expect(system).toMatch(/## 工作状态[\s\S]*### 已完成/);
    expect(system).toMatch(/## 工作状态[\s\S]*### 进行中/);
    expect(system).toMatch(/## 工作状态[\s\S]*### 阻塞/);
  });

  it('含 terse 要点规则（不允许长段落）', () => {
    const { system } = parts({ conversation: '...' });
    expect(system).toMatch(/terse|要点|简洁/);
  });

  it('含「保留精确标识符」规则（路径 / 符号 / 命令 / 错误串）', () => {
    const { system } = parts({ conversation: '...' });
    // spec §4.1: 保留精确文件路径/符号/命令/错误串
    expect(system).toMatch(/路径|符号|命令|错误串/);
  });

  it('含「勿提及摘要过程本身」硬规则', () => {
    const { system } = parts({ conversation: '...' });
    // spec §4.1: 勿提及摘要过程本身
    expect(system).toMatch(/勿提及|不要提及|不要描述/);
  });

  it('含「保留已加载技能与仍生效的流程约束」规则（C1）', () => {
    const { system } = parts({ conversation: '...' });
    // spec §5.1 C1: 已加载的技能块与仍需生效的流程规范 / 检查清单必须保留名称与关键约束、步骤
    expect(system).toContain('loadSkill');
    expect(system).toContain('流程规范');
    expect(system).toMatch(/<skill name="…">|技能/);
    expect(system).toContain('检查清单');
  });

  it('五节顺序固定：目标 → 重要细节 → 工作状态 → 下一步 → 相关文件', () => {
    const { system } = parts({ conversation: '...' });
    const idx = (re: RegExp) => system.search(re);
    const order = [
      idx(/## 目标/),
      idx(/## 重要细节/),
      idx(/## 工作状态/),
      idx(/## 下一步/),
      idx(/## 相关文件/),
    ];
    order.forEach((v) => expect(v).toBeGreaterThan(-1));
    for (let i = 1; i < order.length; i++) {
      const prev = order[i - 1]!;
      const cur = order[i]!;
      expect(cur).toBeGreaterThan(prev);
    }
  });

  it('无 prior 时不输出 <prior-summary>', () => {
    const { all } = parts({ conversation: '...' });
    expect(all).not.toMatch(/<prior-summary>/);
  });
});

describe('buildCompactionMessages - 有 prior 模式（spec §4.1 滚动合并）', () => {
  it('user 包含 <prior-summary> 包裹区与旧摘要原文', () => {
    const { user } = parts({
      conversation: '用户: 你好',
      previousSummary: '## 目标\n让用户登录',
    });
    expect(user).toMatch(/<prior-summary>/);
    expect(user).toMatch(/<\/prior-summary>/);
    expect(user).toContain('## 目标\n让用户登录');
  });

  it('同时保留 <conversation> 块（prior 与 conversation 共存）', () => {
    const { user } = parts({
      conversation: '用户: 新对话',
      previousSummary: '旧摘要',
    });
    expect(user).toMatch(/<prior-summary>/);
    expect(user).toMatch(/<conversation>/);
  });

  it('system 含「冲突以对话为准」合并指令', () => {
    const { system } = parts({
      conversation: '...',
      previousSummary: '...',
    });
    expect(system).toMatch(/冲突.{0,4}对话为准|以对话为准/);
  });

  it('system 含「完成项搬家」指令（已完成的事从对话归入摘要）', () => {
    const { system } = parts({
      conversation: '...',
      previousSummary: '...',
    });
    expect(system).toMatch(/完成项搬家|完成项.{0,6}搬|已完成.{0,6}合并/);
  });

  it('system 含「用户指令与决策必须携带」指令（不得遗漏）', () => {
    const { system } = parts({
      conversation: '...',
      previousSummary: '...',
    });
    expect(system).toMatch(/用户指令|决策|必须携带/);
  });
});

describe('buildCompactionMessages - 边界', () => {
  it('空 conversation 仍能生成模板（不抛错）', () => {
    expect(() => buildCompactionMessages({ conversation: '' })).not.toThrow();
  });

  it('空 previousSummary 等同无 prior 模式（不输出 prior 块）', () => {
    const { all } = parts({
      conversation: '...',
      previousSummary: '',
    });
    expect(all).not.toMatch(/<prior-summary>/);
  });

  it('undefined previousSummary 不输出 prior 块（防御空字符串边界）', () => {
    const { all } = parts({ conversation: '...' });
    expect(all).not.toMatch(/<prior-summary>/);
  });
});
