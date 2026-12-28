// renderer/src/lib/text-hygiene.test.ts
//
// electron/tests/storage/text-hygiene.test.ts 的镜像同款断言（F3）——
// 主进程无法 import renderer 源码，双侧镜像实现靠同款测试锁语义一致。
import { describe, it, expect } from 'vitest';
import { HiddenContextStripper, stripHiddenContext } from './text-hygiene';

describe('stripHiddenContext（electron 侧镜像）', () => {
  it('无标签文本原样透传（快速路径）', () => {
    const text = '普通正文，含 XML 词汇 <task> 但无 secrecy 标签。';
    expect(stripHiddenContext(text)).toBe(text);
  });

  it('完整块剥离，块前正文保留', () => {
    const text = '开始执行。\n<secrecy>工具预算 50 次，累计约 25 次</secrecy>\n第三轮开始。';
    const out = stripHiddenContext(text);
    expect(out).toContain('开始执行。');
    expect(out).toContain('第三轮开始。');
    expect(out).not.toContain('secrecy');
    expect(out).not.toContain('工具预算');
  });

  it('多个完整块全部剥离', () => {
    expect(stripHiddenContext('A<secrecy>一</secrecy>B<secrecy>二</secrecy>C')).toBe('ABC');
  });

  it('未闭合尾段剥离（流式中途——开标签起全部隐藏）', () => {
    expect(stripHiddenContext('正文。<secrecy>正在写的私有规划')).toBe('正文。');
  });

  it('跨行块剥离', () => {
    const text = '前文\n<secrecy>\n用户要求进行第三轮：\n- 计划 A\n</secrecy>\n后文';
    const out = stripHiddenContext(text);
    expect(out).toContain('前文');
    expect(out).toContain('后文');
    expect(out).not.toContain('第三轮');
  });

  it('仅剩块时结果为空串', () => {
    expect(stripHiddenContext('<secrecy>x</secrecy>')).toBe('');
  });
});

// HiddenContextStripper 增量剥离的确定性差分参照：mulberry32（与聚合器测试同一实现）
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('HiddenContextStripper 增量剥离', () => {
  /** 逐批喂并逐前缀断言：任意前缀的 value() 必须等于 stripHiddenContext(拼接前缀)。 */
  function expectEquivalentPerPrefix(deltas: string[]): HiddenContextStripper {
    const s = new HiddenContextStripper();
    expect(s.value()).toBe(stripHiddenContext(''));
    let joined = '';
    for (const delta of deltas) {
      s.append(delta);
      joined += delta;
      expect(s.value(), `前缀 ${JSON.stringify(joined)}`).toBe(stripHiddenContext(joined));
    }
    return s;
  }

  it('纯可见文本', () => {
    const s = expectEquivalentPerPrefix(['可见文本', '续写']);
    expect(s.value()).toBe('可见文本续写');
  });

  it('完整块：可见<secrecy>隐藏</secrecy>后续', () => {
    const full = '可见<secrecy>隐藏</secrecy>后续';
    const s = new HiddenContextStripper(full);
    expect(s.value()).toBe('可见后续');
    expectEquivalentPerPrefix([full]);
  });

  it('未闭合尾段：结尾<secrecy>未闭合', () => {
    const full = '结尾<secrecy>未闭合';
    const s = new HiddenContextStripper(full);
    expect(s.value()).toBe('结尾');
    expectEquivalentPerPrefix([full]);
    // 未闭合后闭标签到达，隐藏内容转为完整块并露出后续
    s.append('</secrecy>露出');
    expect(s.value()).toBe('结尾露出');
    expect(s.value()).toBe(stripHiddenContext(full + '</secrecy>露出'));
  });

  it('多块连续', () => {
    const deltas = ['A<secrecy>一</secrecy>B', '<secrecy>二</secrecy>C'];
    const s = expectEquivalentPerPrefix(deltas);
    expect(s.value()).toBe('ABC');
    expect(s.value()).toBe(stripHiddenContext(deltas.join('')));
  });

  it('嵌套：<secrecy><secrecy>x</secrecy>y 与全文参照一致', () => {
    const deltas = ['<secrecy><secrecy>x', '</secrecy>y'];
    const s = expectEquivalentPerPrefix(deltas);
    expect(s.value()).toBe(stripHiddenContext(deltas.join('')));
  });

  it('杂散闭标签 a</secrecy>b 原样保留', () => {
    const deltas = ['a</secrecy>', 'b'];
    const s = expectEquivalentPerPrefix(deltas);
    expect(s.value()).toBe('a</secrecy>b');
  });

  it('开标签逐位置切开：<secrecy> 的每个切点分两批喂', () => {
    const full = '可见<secrecy>隐藏</secrecy>后续';
    const openAt = full.indexOf('<secrecy>');
    expect(openAt).toBeGreaterThanOrEqual(0);
    for (let k = 1; k < '<secrecy>'.length; k++) {
      const cut = openAt + k;
      expectEquivalentPerPrefix([full.slice(0, cut), full.slice(cut)]);
    }
  });

  it('闭标签逐位置切开（含 </secrecy + > 这一刀）：内部态尾窗 9 不被截断', () => {
    const full = '可见<secrecy>隐藏</secrecy>后续';
    const closeAt = full.indexOf('</secrecy>');
    expect(closeAt).toBeGreaterThanOrEqual(0);
    for (let k = 1; k < '</secrecy>'.length; k++) {
      const cut = closeAt + k;
      expectEquivalentPerPrefix([full.slice(0, cut), full.slice(cut)]);
    }
    // 点名 </secrecy 与 > 分两批：内部态尾串恰好 9 个字符，截短就丢闭标签
    const s = expectEquivalentPerPrefix(['甲<secrecy>隐</secrecy', '>乙']);
    expect(s.value()).toBe('甲乙');
  });

  it('空串 append("") 不改值（外部态与内部态）', () => {
    const outside = new HiddenContextStripper('可见<sec');
    const beforeOutside = outside.value();
    outside.append('');
    expect(outside.value()).toBe(beforeOutside);

    const inside = new HiddenContextStripper('可见<secrecy>隐藏');
    const beforeInside = inside.value();
    inside.append('');
    expect(inside.value()).toBe(beforeInside);
  });

  it('构造器传全文后继续 append', () => {
    const s = new HiddenContextStripper('可见<secrecy>隐藏</secrecy>后');
    expect(s.value()).toBe('可见后');
    s.append('续<secrecy>再隐藏</secrecy>完');
    expect(s.value()).toBe('可见后续完');
    expect(s.value()).toBe(stripHiddenContext('可见<secrecy>隐藏</secrecy>后续<secrecy>再隐藏</secrecy>完'));
  });

  it('确定性差分：mulberry32（种子 1、7、42，各 200 个随机序列）逐批等价', () => {
    const pool = [
      '甲',
      '乙',
      '可见',
      '续写',
      '<secrecy>',
      '</secrecy>',
      '<sec',
      're',
      'cy>',
      '</secrecy',
      '>',
      '<secrecy>x</secrecy>',
      '<',
      '</',
      '</sec',
    ];
    for (const seed of [1, 7, 42]) {
      const rnd = mulberry32(seed);
      for (let seq = 0; seq < 200; seq++) {
        const s = new HiddenContextStripper();
        const batches = 1 + Math.floor(rnd() * 6);
        let joined = '';
        for (let b = 0; b < batches; b++) {
          const pieces = 1 + Math.floor(rnd() * 3);
          let delta = '';
          for (let p = 0; p < pieces; p++) delta += pool[Math.floor(rnd() * pool.length)]!;
          s.append(delta);
          joined += delta;
          expect(s.value(), `seed=${seed} 序列 ${seq} 批 ${b + 1}`).toBe(stripHiddenContext(joined));
        }
      }
    }
  });
});
