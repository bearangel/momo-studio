// electron/tests/storage/messages/event-type-sync.test.ts
//
// 事件类型并集的跨端同步锁（源码读取型，先例 recurrence-rule-sync.test.ts）：
// electron/src/main/storage/messages/events-repo.ts 的 MessageEventRow['eventType']
// 与 renderer/src/ipc/types.d.ts 的 MessageEventRow['eventType'] 是「跨进程独立定义、
// 仅结构对齐」的一对——事件行经 IPC 推给 renderer，主进程并集少一个成员时
// 镜像行的事件类型过不了渲染层的类型（Task 10 修复轮只补了渲染层那份 'thinking'，
// 两端漂移到 Task 13a 才补齐）。两侧各自用正则从源码里抽出 eventType 字段的
// 字面量并集成员，断言两个集合相等——单边增删立即红。
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const MAIN_REL = '../../../src/main/storage/messages/events-repo.ts';
const RENDERER_REL = '../../../../renderer/src/ipc/types.d.ts';

/**
 * 从源码里抽出 eventType 字段的字面量并集成员。
 * 锚定「字段名换行后跟 | 'xxx'」的并集形态（types.d.ts 里另有 eventType: string; 的
 * 非并集字段，不能按字段名裸找）；联合块的终点 = 块内首个「| 'xxx';」收尾行；
 * 成员抽取前剥掉行首 // 注释行（两侧并集里都夹注释，注释里的引号不参与比对）。
 */
function eventTypeUnionMembers(rel: string): string[] {
  const src = fs.readFileSync(path.resolve(__dirname, rel), 'utf8');
  const startMatch = /eventType:\s*\n\s*\|/.exec(src);
  if (startMatch === null) throw new Error(`${rel} 里找不到 eventType 并集字段`);
  const rest = src.slice(startMatch.index);
  const endMatch = /\|\s*'[^']+'\s*;/.exec(rest);
  if (endMatch === null) throw new Error(`${rel} 的 eventType 并集没有「| 'xxx';」收尾行`);
  const block = rest
    .slice(0, endMatch.index + endMatch[0].length)
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('//'))
    .join('\n');
  const members = [...block.matchAll(/\|\s*'([^']+)'/g)].map((m) => m[1]!);
  if (members.length === 0) throw new Error(`${rel} 的 eventType 并集抽不出成员`);
  return members;
}

describe('MessageEventRow.eventType 并集 — electron ↔ renderer 同步锁', () => {
  it('两侧并集成员集合相等（单边增删立即红）', () => {
    const main = eventTypeUnionMembers(MAIN_REL);
    const renderer = eventTypeUnionMembers(RENDERER_REL);
    expect([...main].sort()).toEqual([...renderer].sort());
  });

  it('两侧都含镜像复制带来的 legacy thinking 成员（Task 10 只补渲染层、Task 13a 补齐主进程）', () => {
    expect(eventTypeUnionMembers(MAIN_REL)).toContain('thinking');
    expect(eventTypeUnionMembers(RENDERER_REL)).toContain('thinking');
  });
});
