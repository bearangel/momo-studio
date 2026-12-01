// electron/tests/agent/runner-lookup-lock.test.ts
//
// runner 裸键查找允许清单（源码读取型回归锁；评审 I-1 + 设计 §7.1「单一解析器」）：
// 递归读 src/main/**/*.ts 全部源码，按行剔除注释行后统计三种裸键查找调用
//（`runners.get(` / `agentRunners.get(` / `agentRunners.has(`），断言出现位置
// **恰好**等于下方允许清单。新代码再想裸键查找 runner，本文件即红——必须改走
// `runnerFor(sessionId, assignmentId)`（RouterService 单点）或
// `scopeForSession(...)` + `runtimeKey(scope)` 解析作用域后取。
//
// 仓库先例：tests/agent/runtime-child-electron-isolation.test.ts（读源码双向锁，
// 新增模块无需登记）；tests/agent/dispatch-reply-status.test.ts（readFileSync 读源）。
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const SRC_MAIN = path.resolve(__dirname, '../../src/main');

type Pattern = 'runners.get(' | 'agentRunners.get(' | 'agentRunners.has(';
const PATTERNS: Pattern[] = ['runners.get(', 'agentRunners.get(', 'agentRunners.has('];

interface Hit {
  pattern: Pattern;
  line: string;
  lineNo: number;
  /** 命中在整份文件里的字符偏移（「方法体内」区间断言用） */
  offset: number;
}

/** 注册表自身（键的存取单点）：其内部对两个 Map 的读写不计——agent/runtime-registry.ts */
const REGISTRY_FILE = 'agent/runtime-registry.ts';

/** 允许清单：文件（相对 src/main 的 posix 路径）→ 允许的命中规则。
 *  - count：该 pattern 在本文件的（非注释行）出现次数
 *  - lineIncludes：命中行必须同时包含的片段
 *  - within：可选 [起标记, 止标记]——命中位置必须落在两标记之间（方法体内）
 *  agent/runtime-registry.ts 是注册表自身（键的存取单点），不在清单即不计 */
const ALLOWED: Record<
  string,
  Array<{ pattern: Pattern; count: number; lineIncludes: string[]; within?: [string, string] }>
> = {
  // RouterService 的 runnerFor——全部 runner 查找的单点（§7.1）
  'agent/router-service.ts': [
    {
      pattern: 'runners.get(',
      count: 1,
      lineIncludes: ['runtimeKey(scope)'],
      within: ['private runnerFor', 'private async pullUpRunner'],
    },
  ],
  // cycle-lifecycle：仅作为「未注入 runnerFor」的回退分支存在
  'agent/cycle-lifecycle.ts': [{ pattern: 'runners.get(', count: 1, lineIncludes: ['deps.runnerFor'] }],
  // 续跑按执行会话解析作用域后取（§7.3）
  'task/resume.ts': [{ pattern: 'agentRunners.get(', count: 1, lineIncludes: ['runtimeKey(scope)'] }],
  // 泳道按会话解析作用域后取
  'task/ipc.handlers.ts': [{ pattern: 'agentRunners.get(', count: 1, lineIncludes: ['runtimeKey('] }],
  // start 链幂等守卫按运行键判定
  'agent/start-chain.ts': [{ pattern: 'agentRunners.has(', count: 1, lineIncludes: ['runtimeKey(scope)'] }],
  // 启动恢复按基础作用域键判定（基础键 = member.instanceId 本身）
  'agent/init-runtime.ts': [{ pattern: 'agentRunners.has(', count: 1, lineIncludes: ['member.instanceId'] }],
  // dispatcher（2.1 预留未接线）：裸键查找只作为「未注入 runnerFor」的回退分支存在
  'task/dispatcher.ts': [{ pattern: 'runners.get(', count: 1, lineIncludes: ['runnerFor'] }],
};

/** 递归收集 src/main 下全部 .ts 源文件（绝对路径） */
function collectSourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) collectSourceFiles(abs, out);
    else if (entry.isFile() && entry.name.endsWith('.ts')) out.push(abs);
  }
  return out;
}

/** 扫描单文件：统计三种 pattern 的非注释行命中（行位置 + 文件内偏移） */
function scanFile(absPath: string): Hit[] {
  const src = fs.readFileSync(absPath, 'utf8');
  const hits: Hit[] = [];
  let offset = 0;
  for (const [i, rawLine] of src.split('\n').entries()) {
    const lineStart = offset;
    offset += rawLine.length + 1;
    // 注释行剔除：以 // 开头（允许前导空白）的行不计——文档注释里的键形状示例不算调用
    if (rawLine.trim().startsWith('//')) continue;
    for (const pattern of PATTERNS) {
      let idx = rawLine.indexOf(pattern);
      while (idx !== -1) {
        hits.push({ pattern, line: rawLine, lineNo: i + 1, offset: lineStart + idx });
        idx = rawLine.indexOf(pattern, idx + pattern.length);
      }
    }
  }
  return hits;
}

describe('runner 裸键查找允许清单（源码读取型回归锁，设计 §7.1）', () => {
  it('全源码扫描：三种裸键查找的出现位置恰好等于允许清单', () => {
    const files = collectSourceFiles(SRC_MAIN).sort();
    // 扫描面健全性：src/main 全树确实被覆盖（几十个源文件的量级）
    expect(files.length).toBeGreaterThan(50);

    const violations: string[] = [];
    for (const abs of files) {
      const posix = path.relative(SRC_MAIN, abs).split(path.sep).join('/');
      const hits = scanFile(abs);
      const rules = ALLOWED[posix];
      if (!rules) {
        // 不在允许清单的文件：三种裸键查找一律 0 次
        for (const h of hits) {
          if (posix === REGISTRY_FILE) continue; // 注册表自身不计
          violations.push(`${posix}:${h.lineNo} 不在允许清单却出现 ${h.pattern} → ${h.line.trim()}`);
        }
        continue;
      }
      const full = fs.readFileSync(abs, 'utf8');
      for (const rule of rules) {
        const matching = hits.filter((h) => h.pattern === rule.pattern);
        if (matching.length !== rule.count) {
          violations.push(
            `${posix}: ${rule.pattern} 期望 ${rule.count} 次，实际 ${matching.length} 次`,
          );
          continue;
        }
        for (const h of matching) {
          for (const frag of rule.lineIncludes) {
            if (!h.line.includes(frag)) {
              violations.push(`${posix}:${h.lineNo} 行缺片段「${frag}」→ ${h.line.trim()}`);
            }
          }
          if (rule.within) {
            const [startMarker, endMarker] = rule.within;
            const start = full.indexOf(startMarker);
            const end = full.indexOf(endMarker);
            if (start === -1 || end === -1 || h.offset <= start || h.offset >= end) {
              violations.push(
                `${posix}:${h.lineNo} 不在「${startMarker} … ${endMarker}」区间内（方法体漂移）`,
              );
            }
          }
        }
      }
    }
    expect(violations).toEqual([]);
  });
});
