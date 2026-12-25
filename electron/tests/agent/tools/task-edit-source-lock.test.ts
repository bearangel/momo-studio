// electron/tests/agent/tools/task-edit-source-lock.test.ts
//
// 源码读取型回归锁（设计 docs/specs/2026-12-24-agent-task-update-cancel-design.md）：
// 1. agent-task-edit.ts 不直写 status——状态只能经入队（executeMove → enqueueTask）或
//    取消（cancelTask → markTaskCancelled）改变，不出现 transitionTaskStatus、
//    也不出现 updateTask(…status 的写法（§2 反目标 / §6）；
// 2. task-tools.ts 只动态 import agent-task-edit——静态 import（含 re-export）会把
//    task/lifecycle.ts 等主进程宽依赖拉进子进程工具模块（§8 的模块环缘由）；
// 3. agent-task-edit.ts / update-service.ts / targets.ts 不 import electron——三个叶子
//    都被子进程可达模块或导入环门禁覆盖（叶子纪律，见各文件头注释）；
// 4. renderer/src/lib/tool-companions.ts 的 ROW_COMPANIONS 不含 update_task / cancel_task
//    （D12：不给两个新工具挂伴随，能力面板按整行名单删的既有逻辑零改动）。
//
// 先例：tests/agent/runner-lookup-lock.test.ts（readFileSync 读源码的允许清单锁）、
// tests/agent/runtime-child-electron-isolation.test.ts（electron 值依赖锁）。
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const SRC_MAIN = path.join(REPO_ROOT, 'electron/src/main');
const AGENT_TASK_EDIT = path.join(SRC_MAIN, 'agent/tools/agent-task-edit.ts');
const TASK_TOOLS = path.join(SRC_MAIN, 'agent/tools/task-tools.ts');
const UPDATE_SERVICE = path.join(SRC_MAIN, 'task/update-service.ts');
const TARGETS = path.join(SRC_MAIN, 'task/targets.ts');
const TOOL_COMPANIONS = path.join(REPO_ROOT, 'renderer/src/lib/tool-companions.ts');

/** 去掉块注释与行注释：说明文字里提到的「不直写 status」不算违规 */
function stripComments(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

/** 提取某个被调函数名全部调用的完整参数文本（括号配对；这些文件里参数无嵌套字符串括号） */
function extractCallArgs(code: string, callee: string): string[] {
  const re = new RegExp(`(^|[^\\w$.])${callee}\\s*\\(`, 'g');
  const all: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(code)) !== null) {
    const start = m.index + m[0].length;
    let i = start;
    let depth = 1;
    while (i < code.length && depth > 0) {
      const ch = code[i];
      if (ch === '(') depth++;
      else if (ch === ')') depth--;
      i++;
    }
    if (depth === 0) all.push(code.slice(start, i - 1));
  }
  return all;
}

/** 找出所有参数里提到 status 的 updateTask(...) 调用（锁的判定体，抽出来供正锚自证） */
function offendingStatusWrites(code: string): string[] {
  return extractCallArgs(code, 'updateTask')
    .filter((args) => /\bstatus\b/.test(args))
    .map((args) => `updateTask(${args.replace(/\s+/g, ' ').trim()})`);
}

/** 静态 re-export / import-from 指向 agent-task-edit（任意前缀路径都算） */
const STATIC_FROM_AGENT_TASK_EDIT = /\bfrom\s+['"][^'"]*agent-task-edit['"]/;

/** 静态 import / re-export / require 指向 agent-task-edit 的形态（任意前缀路径都算） */
const STATIC_AGENT_TASK_EDIT_PATTERNS: RegExp[] = [
  STATIC_FROM_AGENT_TASK_EDIT,
  /\bimport\s+['"][^'"]*agent-task-edit['"]/,
  /\brequire\s*\(\s*['"][^'"]*agent-task-edit['"]\s*\)/,
];

describe('agent 修改与取消看板任务——源码读取型锁', () => {
  it("agent-task-edit.ts 不直写 status：源码不含 transitionTaskStatus，也不含 updateTask(…status 的写法", () => {
    const code = stripComments(fs.readFileSync(AGENT_TASK_EDIT, 'utf8'));
    expect(code).not.toMatch(/\btransitionTaskStatus\b/);
    expect(offendingStatusWrites(code)).toEqual([]);
  });

  it('正锚：updateTask(…status 的判定体对违规写法必须能命中（防判定体退化成恒空）', () => {
    // 与真源码走同一个判定体——构造的违规样本必须被检出
    expect(offendingStatusWrites("await updateTask(id, { status: 'x' });")).toEqual([
      "updateTask(id, { status: 'x' })",
    ]);
    expect(
      offendingStatusWrites('updateTask(id, {\n  title: "a",\n  status: next,\n})'),
    ).toHaveLength(1);
    // 对照：不带 status 的调用不误报
    expect(offendingStatusWrites("updateTask(id, { groupId: null });")).toEqual([]);
    // 正锚同样覆盖静态导入扫描：re-export / 前置路径变体都能被同一组形态命中
    expect("export { agentUpdateTask } from './agent-task-edit';").toMatch(
      STATIC_FROM_AGENT_TASK_EDIT,
    );
    expect("import { x } from '../../agent/tools/agent-task-edit';").toMatch(
      STATIC_FROM_AGENT_TASK_EDIT,
    );
  });

  it("task-tools.ts 只动态 import agent-task-edit（无静态 import / re-export）", () => {
    const code = stripComments(fs.readFileSync(TASK_TOOLS, 'utf8'));
    for (const pattern of STATIC_AGENT_TASK_EDIT_PATTERNS) {
      expect(code).not.toMatch(pattern);
    }
    // 非 fork 环境的本地入口确实经函数体内的动态 import 接入（两处：update_task / cancel_task）
    expect(code).toMatch(/\bimport\s*\(\s*['"]\.\/agent-task-edit['"]\s*\)/);
  });

  it('agent-task-edit.ts / update-service.ts / targets.ts 不 import electron', () => {
    for (const file of [AGENT_TASK_EDIT, UPDATE_SERVICE, TARGETS]) {
      const code = stripComments(fs.readFileSync(file, 'utf8'));
      const hits =
        code.match(
          /(?:\bfrom\s+|\brequire\s*\(\s*|\bimport\s*\(\s*|\bimport\s+)['"]electron['"]/g,
        ) ?? [];
      expect(hits, path.relative(REPO_ROOT, file)).toEqual([]);
    }
  });

  it('renderer/src/lib/tool-companions.ts 的 ROW_COMPANIONS 不含 update_task / cancel_task（D12：不挂多宿主伴随）', () => {
    const code = stripComments(fs.readFileSync(TOOL_COMPANIONS, 'utf8'));
    const start = code.indexOf('ROW_COMPANIONS');
    const end = code.indexOf(']);', start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const mapBody = code.slice(start, end);
    // 扫描面健全性：确实截到了那张表（既有条目在）
    expect(mapBody).toContain('create_task');
    expect(mapBody).not.toMatch(/['"`](?:update_task|cancel_task)['"`]/);
  });
});
