// electron/tests/agent/stub-executor-probe.ts
//
// 无 DB 回合级测试共用的执行者探针 DB 边界打桩（P2-R9 跟进，七个文件共用本工厂）。
//
// 背景：runChatLoop 每回合开跑经 resolveRuntimeRoles → hasActiveBoardTask →
// listTasks 探查执行者角色。无 DB 的测试文件（不 runMigrations）跑到这里会撞
// 「no such table: tasks」——生产代码的容错 catch 会兜住，但每次跑都在 stderr
// 刷「执行者探针读库失败…」，既噪又诱导人忽略真失败。
//
// 做法：照 runtime-entry-todo-wrapup.test.ts 的先例，在 DB 边界把 listTasks
// 覆写为返回空数组——探针拿到「无在跑看板任务」的确定答案（与生产 catch 兜底
// 同语义），stderr 保持安静。只覆写这一个导出，其余任务 repo 函数保持真实实现。
//
// 用法（各测试文件顶部，与 llm-provider mock 并列；vi.mock 会被 hoist 到 import 之前，
// 所以工厂体内要经动态 import 取本函数——直接传函数名会撞 TDZ）：
//   vi.mock('../../src/main/storage/tasks/repo', async (importOriginal) => {
//     const { stubExecutorProbeTasksRepo } = await import('./stub-executor-probe');
//     return stubExecutorProbeTasksRepo(importOriginal);
//   });
import { vi } from 'vitest';
import type * as TasksRepo from '../../src/main/storage/tasks/repo';

export async function stubExecutorProbeTasksRepo(
  importOriginal: () => Promise<typeof TasksRepo>,
): Promise<typeof TasksRepo> {
  const actual = await importOriginal();
  return {
    ...actual,
    listTasks: vi.fn(() => []),
  };
}
