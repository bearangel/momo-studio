// electron/tests/agent/steer-evidence.test.ts
//
// steerEventRendersRow 回归矩阵（R8 匹配收紧，整分支终审修复波 2026-12-19）：
// 族内一条 steer 事件正文是否「渲染过」某条 sender='owner' 的行。纯函数、零 IO。
//
// 规则：行正文为空 → 仅事件正文也为空才算；相等 → 算；否则事件正文须是完整的
// 周期合批体（`[用户补充 i/n] 原文` 按 `\n\n` 拼接）且行正文还原为其中一段。
// 「包含」不算——那正是要修的误判（没被读到的短插话是别的事件正文的子串）。
//
// 端到端锁在 session-context-reconstructor.test.ts（R8-17 子串不算证据 / R8-18
// 合批体含跨空行的多段原文）；合批体的往返锁（由生产代码实际拼出）在
// cycle-inject.test.ts ③b。
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { steerEventRendersRow } from '../../src/main/agent/steer-evidence';

/** 两段合批体（router-service.mergedInjectBody 的形状） */
const MERGED_2 = '[用户补充 1/2] 先查资料\n\n[用户补充 2/2] 顺便看看服务起了没';
/** 三段合批体：首段原文自带空行（原文里的 `\n\n` 与段间的 `\n\n` 同字符） */
const MULTI_LINE_BODY = '第一段说明\n\n第二段说明';
const MERGED_3 = `[用户补充 1/3] ${MULTI_LINE_BODY}\n\n[用户补充 2/3] 继续\n\n[用户补充 3/3] 请继续推进，不用等我确认`;

describe('steerEventRendersRow（R8 证据判定：相等或合批段，不按包含）', () => {
  it('事件正文与行正文相等 → 证据（写行与 steer 用同一个字符串）', () => {
    expect(steerEventRendersRow('原文', '原文')).toBe(true);
    expect(steerEventRendersRow('', '')).toBe(true);
  });

  it('行正文是事件正文的子串 → 不算证据（「继续」恰是同族另一条插话的一部分）', () => {
    expect(steerEventRendersRow('请继续推进，不用等我确认', '继续')).toBe(false);
    expect(steerEventRendersRow('请继续推进，不用等我确认', '继续推进')).toBe(false);
    expect(steerEventRendersRow('继续', '继')).toBe(false);
    // 事件正文是行正文的一部分（反向包含）同样不算
    expect(steerEventRendersRow('继续', '继续推进')).toBe(false);
    // 差一个换行也不算（相等是逐字相等）
    expect(steerEventRendersRow('原文\n', '原文')).toBe(false);
  });

  it('空正文的行：仅事件正文也是空串才算；合批体里的空段不算', () => {
    // 空串是任何字符串的子串——不按相等判就会被任何一条事件误判成已渲染
    expect(steerEventRendersRow('别的补充', '')).toBe(false);
    expect(steerEventRendersRow(MERGED_2, '')).toBe(false);
    expect(steerEventRendersRow('[用户补充 1/2] \n\n[用户补充 2/2] 继续', '')).toBe(false);
  });

  it('合批体：每条原文都按段还原认出；子串与跨段拼接不算', () => {
    expect(steerEventRendersRow(MERGED_2, '先查资料')).toBe(true);
    expect(steerEventRendersRow(MERGED_2, '顺便看看服务起了没')).toBe(true);
    // 原文的子串
    expect(steerEventRendersRow(MERGED_2, '查资料')).toBe(false);
    expect(steerEventRendersRow(MERGED_2, '服务起了没')).toBe(false);
    // 跨段的拼接（从第一段中途到第二段）
    expect(steerEventRendersRow(MERGED_2, '资料\n\n[用户补充 2/2] 顺便')).toBe(false);
  });

  it('合批体含跨空行的多段原文 → 原文里的 `\\n\\n` 不被当成段界，三段各自还原', () => {
    expect(steerEventRendersRow(MERGED_3, MULTI_LINE_BODY)).toBe(true);
    expect(steerEventRendersRow(MERGED_3, '继续')).toBe(true);
    expect(steerEventRendersRow(MERGED_3, '请继续推进，不用等我确认')).toBe(true);
    // 被空行切开的半段、相邻两段的拼接都不算
    expect(steerEventRendersRow(MERGED_3, '第一段说明')).toBe(false);
    expect(steerEventRendersRow(MERGED_3, '第二段说明')).toBe(false);
    expect(steerEventRendersRow(MERGED_3, '第二段说明\n\n继续')).toBe(false);
    expect(steerEventRendersRow(MERGED_3, '继续\n\n[用户补充 3/3] 请继续推进，不用等我确认')).toBe(false);
  });

  it('合批体里两条原文相同 → 都认（按值还原，与序号无关）', () => {
    expect(steerEventRendersRow('[用户补充 1/2] 继续\n\n[用户补充 2/2] 继续', '继续')).toBe(true);
  });

  it('残缺 / 非法的合批形态 → 不算证据（可能是用户手打的段首）', () => {
    // 只有第 1 段：与「用户手打了一句带前缀的话」分不出，不算合批体
    expect(steerEventRendersRow('[用户补充 1/2] 你好', '你好')).toBe(false);
    // 段号不连续 / 首段不是 1 / 单条套前缀（生产不合批单条）
    expect(steerEventRendersRow('[用户补充 1/3] A\n\n[用户补充 3/3] C', 'A')).toBe(false);
    expect(steerEventRendersRow('[用户补充 2/2] A\n\n[用户补充 1/2] B', 'A')).toBe(false);
    expect(steerEventRendersRow('[用户补充 1/1] A', 'A')).toBe(false);
    // 首段段首不在串首 / 段首缺分隔空格
    expect(steerEventRendersRow(`前缀 ${MERGED_2}`, '先查资料')).toBe(false);
    expect(steerEventRendersRow('[用户补充 1/2]A\n\n[用户补充 2/2] B', 'A')).toBe(false);
    // n 不是安全整数
    expect(steerEventRendersRow('[用户补充 1/99999999999999999999] A', 'A')).toBe(false);
  });

  it('已知限制：原文自身含段首形态 → 切点落错，对不上的原行不算证据（双份而不丢行）', () => {
    // 合批格式不做转义：第一条原文 'x\n\n[用户补充 2/3] y' 自带段首形态
    const merged = '[用户补充 1/3] x\n\n[用户补充 2/3] y\n\n[用户补充 2/3] B\n\n[用户补充 3/3] C';
    // 顺序切分把第一段切成 'x'——完整的原行对不上段，不算证据、照常渲染
    expect(steerEventRendersRow(merged, 'x\n\n[用户补充 2/3] y')).toBe(false);
    // 同一批里第二条原文 B 也对不上（段正文是 'y\n\n[用户补充 2/3] B'）
    expect(steerEventRendersRow(merged, 'B')).toBe(false);
    // 第三条正常
    expect(steerEventRendersRow(merged, 'C')).toBe(true);
  });
});

// ─── 叶子纪律锁（源码读取型，照 member-model.test.ts）──────────────────────────

const STEER_EVIDENCE_SRC = path.resolve(__dirname, '../../src/main/agent/steer-evidence.ts');
const TURN_RECONSTRUCTOR_SRC = path.resolve(__dirname, '../../src/main/agent/turn-reconstructor.ts');

/** 抽出全部 import / require 的模块说明符（静态 / 仅类型 / 动态 / require），注释行不参与 */
function extractImportSpecifiers(src: string): string[] {
  const code = src
    .split('\n')
    .filter((line) => !/^\s*(\/\/|\/\*|\*)/.test(line))
    .join('\n');
  const found: string[] = [];
  const patterns = [
    /\bfrom\s+['"]([^'"]+)['"]/g,
    /\bimport\s+['"]([^'"]+)['"]/g,
    /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\brequire\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  for (const re of patterns) {
    for (const m of code.matchAll(re)) found.push(m[1]!);
  }
  return found;
}

describe('叶子纪律锁：steer-evidence.ts 零依赖', () => {
  it('steer-evidence.ts 不含任何 import / require；turn-reconstructor 经 ./steer-evidence 引入它', () => {
    const src = fs.readFileSync(STEER_EVIDENCE_SRC, 'utf8');
    // 读的确实是目标文件
    expect(src).toContain('export function steerEventRendersRow');
    // 扫描面健全性：同一组正则在消费方源码上抽得到这条例入（正则失效时这里先红，
    // 而不是空集合恒绿）——顺带钉住 turn-reconstructor 的接线
    expect(extractImportSpecifiers(fs.readFileSync(TURN_RECONSTRUCTOR_SRC, 'utf8'))).toContain(
      './steer-evidence',
    );
    // 叶子：turn-reconstructor 引入它不带入任何新的依赖边（含值导入图里的环）
    expect(extractImportSpecifiers(src)).toEqual([]);
  });
});
