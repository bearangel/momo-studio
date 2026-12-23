// electron/tests/skill/bundled-files.test.ts
//
// loadSkill 头部（技能目录 + 附带文件清单）的内容锁（设计 2026-12-22 §6.5）。
// 全部用真实临时目录造文件——清单是给模型看的目录事实，字节数 / 递归文件数 / 先后 /
// 缩进 / 行数上限都对真实文件系统断言；不替换 fs 的行为（只在「只扫一遍」那条用透传的
// spyOn 数调用次数）。
//
// 锁的东西：
//   - 头部四行逐字（目录行 + 说明行 + 两条指引，<slug> / <绝对路径> 代入实际值），以空行结尾
//   - 清单：一层条目全列、目录在前、名字升序；文件带字节数、目录带递归文件数；
//     直接子项 ≤ 12 个的一层目录展开子项（缩进两格）；根目录的 SKILL.md 不列
//   - 行数上限 80（含标题行与缩进行）：放不下时停在上限，末行写省略了多少个一层条目
//   - 点开头的条目（.sha256 / .DS_Store / .git）、符号链接不列也不计数
//   - 目录不存在 / 读不了：只有头部四行，不抛
//   - 只扫一遍：每个目录读一次、每个条目 stat 一次；遍历按清单顺序（目录在前、名字升序）
//   - 访问条目预算（R28）：一次扫描最多访问 2 万个条目——预算逐个条目地用，用完之后不再读
//     下一个子目录、大目录里余下的条目也不再处理；被截断的目录计数是下界，渲染成（N+）
//     并向祖先传播；预算内的目录仍精确
//   - 叶子约束：bundled-files.ts 只依赖 node:fs / node:path
//
// 定值（80 / 12 / 各句文案）在用例里写字面量、不读生产常量——读了常量，「把上限改成
// 别的数」的变异就存活了。

import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  SKILL_DIR_EXPAND_CHILDREN,
  SKILL_FILE_LIST_MAX_LINES,
  SKILL_FILE_SCAN_MAX_ENTRIES,
  __setSkillFileScanBudgetForTest,
  buildSkillHeader,
  listBundledFiles,
} from '../../src/main/skill/bundled-files';

const SLUG = 'demo-skill';
const SKILL_MD = '---\nname: demo-skill\ndescription: 演示\n---\n# 正文\n步骤 1\n';
/** 清单段标题行（设计稿 §6.5 的固定文案） */
const TITLE =
  '- 附带文件（最多两层；目录后的括号是递归文件数；至多 80 行，未列出的用 readResource 列目录）：';
const MODULE_SRC = path.resolve(__dirname, '../../src/main/skill/bundled-files.ts');

let skillDir: string;

beforeEach(() => {
  skillDir = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-skill-bundled-'));
  // 技能根目录一定有 SKILL.md——它是正文本身，不该出现在附带文件清单里
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), SKILL_MD);
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(skillDir, { recursive: true, force: true });
});

/** 在技能目录下写一个文件（自动建父目录） */
function write(rel: string, content: string): void {
  const target = path.join(skillDir, rel);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

/** 清单段的各行 */
function listLines(): string[] {
  return listBundledFiles(skillDir).split('\n');
}

/** 两位序号 */
function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** 任务书给的头部四行（逐字；<slug> 与 <绝对路径> 代入实际值） */
function headerLines(dir: string, slug: string): string[] {
  return [
    `[技能目录] ${dir}`,
    '技能自带的文件都在这个目录下；SKILL.md 里的相对路径（scripts/…、references/…、templates/…）都相对它。',
    `- 读文本文件：readResource(skill="${slug}", path="references/xxx.md")；path 是目录时返回该目录的清单。`,
    `- 运行脚本、复制模板或其它二进制文件：用 bash 写绝对路径，如 python3 "${dir}/scripts/xxx.py"。当前目录是工作空间；不要往技能目录里写，产物写到工作空间。`,
  ];
}

/** 测试这边的独立数法：递归数一个目录里的普通文件（不看清单一眼，自己走一遍；点开头的不算） */
function countFiles(dir: string): number {
  let n = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    if (entry.isDirectory()) n += countFiles(path.join(dir, entry.name));
    else if (entry.isFile()) n += 1;
  }
  return n;
}

/** 测试这边的独立数法：整棵树全部走一遍会访问多少个条目（readdir 读到的名字都算，含点开头的） */
function countAllEntries(dir: string): number {
  let n = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    n += 1;
    if (entry.isDirectory()) n += countAllEntries(path.join(dir, entry.name));
  }
  return n;
}

/**
 * 清单里每个目录行的数字都要对得上：不带 + 的是精确值（== 实际文件数），带 + 的是下界
 * （≤ 实际文件数）。缩进行的路径挂在它上面最近的一层目录上。
 */
function expectDirectoryCounts(root: string, lines: string[]): number {
  let parent = '';
  let checked = 0;
  for (const line of lines) {
    const top = /^([^\s（]+)\/（(\d+)(\+?)）$/.exec(line);
    const child = /^  ([^\s（]+)\/（(\d+)(\+?)）$/.exec(line);
    const m = top ?? child;
    if (!m) continue;
    const rel = top ? m[1]! : `${parent}/${m[1]!}`;
    if (top) parent = m[1]!;
    const shown = Number(m[2]);
    const actual = countFiles(path.join(root, rel));
    if (m[3] === '+') expect(shown, `${rel} 带 +：下界`).toBeLessThanOrEqual(actual);
    else expect(shown, `${rel} 不带 +：精确`).toBe(actual);
    checked += 1;
  }
  // 自检：确实检查到了目录行（正则失效时会在这里红，不会悄悄恒绿）
  expect(checked).toBeGreaterThan(0);
  return checked;
}

/** 在技能根目录下写 n 个一层文件 f000.txt …（每个 1 字节）；先清掉上一轮的 */
function writeTopLevelFiles(count: number): void {
  for (const name of fs.readdirSync(skillDir)) {
    if (name.startsWith('f') && name.endsWith('.txt')) fs.rmSync(path.join(skillDir, name));
  }
  for (let i = 0; i < count; i++) write(`f${String(i).padStart(3, '0')}.txt`, 'x');
}

describe('skill/bundled-files buildSkillHeader（头部四行）', () => {
  it('无附带文件 → 只有目录行与两行指引（逐字），以空行结尾', () => {
    expect(listBundledFiles(skillDir)).toBe('');
    const header = buildSkillHeader(skillDir, SLUG);
    expect(header).toBe(`${headerLines(skillDir, SLUG).join('\n')}\n\n`);
    expect(header).not.toContain('附带文件');
  });

  it('withFileList: false → 不含清单段（目录行与指引照常）', () => {
    write('scripts/run.py', 'print(1)\n');
    write('references/guide.md', '# 指南\n');
    // 对照：缺省带清单
    expect(buildSkillHeader(skillDir, SLUG)).toContain(TITLE);
    const without = buildSkillHeader(skillDir, SLUG, { withFileList: false });
    expect(without).toBe(`${headerLines(skillDir, SLUG).join('\n')}\n\n`);
    expect(without).not.toContain('附带文件');
    expect(without).not.toContain('run.py');
    // 显式 true 与缺省等价
    expect(buildSkillHeader(skillDir, SLUG, { withFileList: true })).toBe(
      buildSkillHeader(skillDir, SLUG),
    );
  });

  it('头部带清单：清单跟在两条指引之后、空行之前；<slug> 与 <绝对路径> 代入实际值', () => {
    write('references/xxx.md', '# x\n');
    const header = buildSkillHeader(skillDir, 'ppt-master');
    const lines = header.split('\n');
    expect(lines.slice(0, 6)).toEqual([
      `[技能目录] ${skillDir}`,
      '技能自带的文件都在这个目录下；SKILL.md 里的相对路径（scripts/…、references/…、templates/…）都相对它。',
      '- 读文本文件：readResource(skill="ppt-master", path="references/xxx.md")；path 是目录时返回该目录的清单。',
      `- 运行脚本、复制模板或其它二进制文件：用 bash 写绝对路径，如 python3 "${skillDir}/scripts/xxx.py"。当前目录是工作空间；不要往技能目录里写，产物写到工作空间。`,
      TITLE,
      'references/（1）',
    ]);
    // 其后只剩缩进行与结尾的空行
    expect(lines.slice(6)).toEqual(['  xxx.md（4）', '', '']);
  });
});

describe('skill/bundled-files listBundledFiles（清单）', () => {
  it('一层条目全列：目录在前、文件带字节数、目录带递归文件数', () => {
    write('zz.md', '# zz\n'); // 5 字节
    write('aa.txt', '中文'); // 6 字节——字节数，不是字符数
    write('scripts/run.py', 'print(1)\n'); // 9 字节
    write('scripts/nested/util.py', 'x'); // scripts 递归 2 个文件
    write('refs/a.md', '12'); // 2 字节
    expect(listLines()).toEqual([
      TITLE,
      'refs/（1）',
      '  a.md（2）',
      'scripts/（2）',
      '  nested/（1）', // 子项里也是目录在前；子目录同样带递归文件数
      '  run.py（9）',
      'aa.txt（6）',
      'zz.md（5）',
    ]);
  });

  it('名字升序是码点序：大写在小写前、按字符比不按数值，不看系统给的目录顺序', () => {
    // 不用只差大小写的两个名字——macOS / Windows 的默认文件系统大小写不敏感，它们是同一个文件
    write('b.txt', 'x');
    write('a10.txt', 'x');
    write('a2.txt', 'x');
    write('Zed.md', 'x');
    write('_under.txt', 'x');
    write('中文.md', 'x');
    // 码点序：'Z'(90) < '_'(95) < 'a'(97) < 'b'(98) < '中'(0x4E2D)；'a10' < 'a2'（按字符比，不按数值）。
    // 大小写不敏感的排序会把 Zed.md 排到最后——这里必须是码点序
    expect(listLines().slice(1)).toEqual([
      'Zed.md（1）',
      '_under.txt（1）',
      'a10.txt（1）',
      'a2.txt（1）',
      'b.txt（1）',
      '中文.md（1）',
    ]);
  });

  it('一层的目录直接子项 ≤ 12 个 → 子项缩进列出；13 个只列目录行', () => {
    expect(SKILL_DIR_EXPAND_CHILDREN).toBe(12);
    for (let i = 0; i < 12; i++) write(`small/f${pad2(i)}.txt`, 'x');
    for (let i = 0; i < 13; i++) write(`big/f${pad2(i)}.txt`, 'x');
    const lines = listLines();
    expect(lines).toHaveLength(1 + 1 + 1 + 12);
    // 13 个直接子项：只有目录行，下一行就是另一个一层条目
    expect(lines.slice(0, 3)).toEqual([TITLE, 'big/（13）', 'small/（12）']);
    expect(lines.slice(3)).toEqual(
      Array.from({ length: 12 }, (_, i) => `  f${pad2(i)}.txt（1）`),
    );
  });

  it('展开与否只看直接子项数：12 个直接子项各带 3 个文件照样展开；第二层不再往下展开', () => {
    for (let d = 0; d < 12; d++) {
      for (let i = 0; i < 3; i++) write(`pack/d${pad2(d)}/f${i}.txt`, 'x');
    }
    const lines = listLines();
    expect(lines).toHaveLength(1 + 1 + 12);
    expect(lines.slice(0, 3)).toEqual([TITLE, 'pack/（36）', '  d00/（3）']);
  });

  it('根目录的 SKILL.md 是正文本身，不进清单；子目录里的同名文件照列', () => {
    write('references/SKILL.md', 'x');
    expect(listLines()).toEqual([TITLE, 'references/（1）', '  SKILL.md（1）']);
  });

  it('点开头的条目与 .sha256 不列、不计入递归文件数', () => {
    write('.sha256', 'abc');
    write('.installed', 'x');
    write('.DS_Store', 'x');
    write('.git/config', 'x');
    write('.hidden.md', 'x');
    write('scripts/.venv/lib.py', 'x');
    write('scripts/real.py', 'x');
    // 只有被隐藏条目撑着的目录：递归文件数 0
    write('only-hidden/.keep', 'x');
    expect(listLines()).toEqual([TITLE, 'only-hidden/（0）', 'scripts/（1）', '  real.py（1）']);
  });

  it.skipIf(process.platform === 'win32')(
    '符号链接不列、不计入递归文件数；指向目录的链接也不跟（跟了会成环）',
    () => {
      write('real.txt', 'x');
      write('scripts/real.py', 'x');
      fs.symlinkSync(path.join(skillDir, 'real.txt'), path.join(skillDir, 'link.txt'));
      fs.symlinkSync(path.join(skillDir, 'nowhere'), path.join(skillDir, 'link-dir')); // 悬空
      fs.symlinkSync(path.join(skillDir, 'scripts'), path.join(skillDir, 'scripts-link')); // 指向目录
      fs.symlinkSync('..', path.join(skillDir, 'scripts', 'up')); // 指回技能根目录
      fs.symlinkSync('real.py', path.join(skillDir, 'scripts', 'alias.py'));
      expect(listLines()).toEqual([TITLE, 'scripts/（1）', '  real.py（1）', 'real.txt（1）']);
    },
  );

  it('定值：清单段行数上限 80', () => {
    expect(SKILL_FILE_LIST_MAX_LINES).toBe(80);
  });

  it('总行数上限 80：恰好放得下（标题 + 79 个条目）不截断', () => {
    writeTopLevelFiles(78);
    expect(listLines()).toHaveLength(79);
    writeTopLevelFiles(79);
    const lines = listLines();
    expect(lines).toHaveLength(80);
    expect(lines[79]).toBe('f078.txt（1）');
    expect(lines[0]).toBe(TITLE);
  });

  it('总行数上限 80，超出注明省略了多少项（100 个一层文件）', () => {
    writeTopLevelFiles(100);
    const lines = listLines();
    expect(lines).toHaveLength(80);
    expect(lines[0]).toBe(TITLE);
    expect(lines[78]).toBe('f077.txt（1）');
    expect(lines[79]).toBe('（另有 22 项未列出，用 readResource 列目录）');
  });

  it('刚一超出就截断：标题 + 78 个条目 + 省略说明 = 80 行', () => {
    writeTopLevelFiles(80);
    const lines = listLines();
    expect(lines).toHaveLength(80);
    expect(lines[77]).toBe('f076.txt（1）');
    expect(lines[79]).toBe('（另有 2 项未列出，用 readResource 列目录）');
  });

  it('放不下时按一层条目整项截断：子项排不下的一层目录整个不列并算进 N，缩进行本身不计入 N', () => {
    // 目录在前：d0–d4 各 12 个子项（5 × 13 = 65 行）+ da 8 个子项（9 行）= 74 行；
    // db（12 个子项，13 行）放不下 → 不列；其后 5 个一层文件也放不下
    for (let d = 0; d < 5; d++) {
      for (let i = 0; i < 12; i++) write(`d${d}/c${pad2(i)}.txt`, 'x');
    }
    for (let i = 0; i < 8; i++) write(`da/c${pad2(i)}.txt`, 'x');
    for (let i = 0; i < 12; i++) write(`db/c${pad2(i)}.txt`, 'x');
    for (let i = 0; i < 5; i++) write(`f${i}.txt`, 'x');
    const lines = listLines();
    // 标题 + 74 行条目 + 省略说明
    expect(lines).toHaveLength(76);
    expect(lines[74]).toBe('  c07.txt（1）'); // da 的最后一个子项
    expect(lines.some((line) => line.startsWith('db/'))).toBe(false);
    // N = db + 5 个文件 = 6（db 的 12 个子项是缩进行，不计入）
    expect(lines[75]).toBe('（另有 6 项未列出，用 readResource 列目录）');
    // 列出来的目录子项都是完整的
    expect(lines.filter((line) => line.startsWith('  '))).toHaveLength(5 * 12 + 8);
  });

  it('缩进行也计入行数：条目数不多、但展开的子项把行数顶过上限时同样截断', () => {
    // 6 个各带 12 个子项的目录 = 78 行，恰好放满条目预算；第 7 个目录放不下
    for (let d = 0; d < 7; d++) {
      for (let i = 0; i < 12; i++) write(`d${d}/c${pad2(i)}.txt`, 'x');
    }
    const lines = listLines();
    expect(lines).toHaveLength(80);
    expect(lines[78]).toBe('  c11.txt（1）');
    expect(lines[79]).toBe('（另有 1 项未列出，用 readResource 列目录）');
  });

  it('目录不存在 → 只有目录行，不抛', () => {
    const missing = path.join(skillDir, 'no-such-dir');
    expect(listBundledFiles(missing)).toBe('');
    expect(() => buildSkillHeader(missing, SLUG)).not.toThrow();
    expect(buildSkillHeader(missing, SLUG)).toBe(`${headerLines(missing, SLUG).join('\n')}\n\n`);
  });

  it('技能目录位置上是个文件（不是目录）→ 没有清单、只有头部，不抛', () => {
    const notDir = path.join(skillDir, 'SKILL.md');
    expect(listBundledFiles(notDir)).toBe('');
    expect(buildSkillHeader(notDir, SLUG)).toBe(`${headerLines(notDir, SLUG).join('\n')}\n\n`);
  });

  // root 不受权限位约束、Windows 的 chmod 不挡读——这两种环境下这条用例的前提不成立
  const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
  it.skipIf(process.platform === 'win32' || isRoot)(
    '无权限读的子目录：按空目录列出（递归文件数 0），不抛',
    () => {
      write('locked/secret.txt', 'x');
      write('ok.txt', 'x');
      const locked = path.join(skillDir, 'locked');
      fs.chmodSync(locked, 0o000);
      try {
        expect(listLines()).toEqual([TITLE, 'locked/（0）', 'ok.txt（1）']);
      } finally {
        fs.chmodSync(locked, 0o700);
      }
    },
  );

  it('只扫一遍：每个目录读一次、每个条目 stat 一次（小树上的等式锁）', () => {
    // 6 个文件、3 个目录（不含根）。重复扫描会让 loadSkill 在运行时子进程里卡住事件循环。
    // 写成等式——桩要是没拦到生产模块的调用，左边是 0，恒红而不是恒绿
    write('a.txt', 'x');
    write('b.txt', 'x');
    write('d1/x.txt', 'x');
    write('d1/y.txt', 'x');
    write('d2/w.txt', 'x');
    write('d2/sub/z.txt', 'x');
    const readdirSpy = vi.spyOn(fs, 'readdirSync');
    const lstatSpy = vi.spyOn(fs, 'lstatSync');

    listBundledFiles(skillDir);

    expect(readdirSpy.mock.calls.length).toBe(1 + 3); // 根 + 3 个目录，各读一次
    expect(lstatSpy.mock.calls.length).toBe(6 + 3); // 每个条目 stat 一次（根目录的 SKILL.md 按名字跳过，不 stat）
  });

  it('遍历按清单顺序：排好（目录在前、名字升序）再逐个往下降——预算在哪个目录上用完才是可预期的', () => {
    // 两个名字让「系统给的目录顺序」与清单顺序必然不同：增补平面的 U+10000 与 U+E000——
    // 按 UTF-8 字节序（POSIX 上 readdirSync 的返回顺序）U+E000 在前（EE < F0）；按清单的 UTF-16 码元序
    //（compareEntries 用 `<` / `>`）U+10000 在前（首码元 0xD800 < 0xE000）——这与码点序（U+E000 < U+10000）相反
    write('\u{10000}/a.txt', 'x');
    write('\uE000/b.txt', 'x');
    write('zzz/c.txt', 'x');
    const readdirSpy = vi.spyOn(fs, 'readdirSync');

    listBundledFiles(skillDir);

    // 根 → zzz → U+10000 → U+E000：与下面清单里的先后一致，不是 readdirSync 给的顺序
    expect(readdirSpy.mock.calls.map((call) => path.relative(skillDir, String(call[0])))).toEqual([
      '',
      'zzz',
      '\u{10000}',
      '\uE000',
    ]);
    // 清单里的先后与读取顺序一致（各只有一个子项，都展开了）
    expect(listLines().slice(1)).toEqual([
      'zzz/（1）',
      '  c.txt（1）',
      '\u{10000}/（1）',
      '  a.txt（1）',
      '\uE000/（1）',
      '  b.txt（1）',
    ]);
  });
});

describe('skill/bundled-files 访问条目预算', () => {
  // 一棵大树三条用例共用（beforeAll 建一次、afterAll 删）。外层是超预算的技能，里面套着一个
  // 完整的 ppt-master 量级技能——它自己也是「预算内」那条用例的技能根：
  //
  //   <big>/SKILL.md
  //   <big>/ppt-master/    排在第 1 个、预算内（12,912 个条目）：计数全部精确
  //   <big>/x-overflow/    预算在这里用完
  //   <big>/z-more/        排在超预算之后：一个目录都没读
  //
  // 「访问条目」= readdirSync 读到的每个子条目各计一次（含随后被跳过的点开头条目）。预算 20,000：
  //   根 4 → ppt-master 12,912（含 3 个点开头条目）→ 12,916
  //   x-overflow 12 → 12,928；q00–q05 各 500 → 15,928；q06 10 → 15,938
  //   s00–s05 各 677 → 15,938 + 4,062 = 20,000（恰好等于预算——也算用完）
  //   其后 s06–s09、q07–q11、z-more 都不再读
  // 落点特意对在预算上：点开头的条目若不计（差 3）、或边界写成「大于」而不是「大于等于」，
  // 都会再多读一个目录，下面的期望随即对不上。
  let bigRoot: string;

  /** 建一个空文件（open + close：比 writeFileSync 快三成——这棵树里两万多个文件靠它） */
  function touch(rel: string): void {
    const target = path.join(bigRoot, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.closeSync(fs.openSync(target, 'w'));
  }

  /** 在 rel 目录下建 count 个空文件 f0 … f<count-1> */
  function touchMany(rel: string, count: number): void {
    for (let i = 0; i < count; i++) touch(`${rel}/f${i}`);
  }

  beforeAll(() => {
    bigRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-skill-budget-'));
    fs.writeFileSync(path.join(bigRoot, 'SKILL.md'), 'x');
    // ppt-master 量级的技能：12,800 个文件 + 3 个点开头的条目（访问条目要算它们，文件数不算）
    const ppt = 'ppt-master';
    fs.mkdirSync(path.join(bigRoot, ppt), { recursive: true });
    fs.writeFileSync(path.join(bigRoot, ppt, 'SKILL.md'), 'x');
    fs.writeFileSync(path.join(bigRoot, ppt, 'requirements.txt'), 'python-pptx\n'); // 12 字节
    touch(`${ppt}/.DS_Store`);
    touchMany(`${ppt}/references`, 38);
    for (let d = 0; d < 6; d++) touchMany(`${ppt}/scripts/mod${d}`, 60);
    touch(`${ppt}/templates/.DS_Store`);
    for (let d = 0; d < 100; d++) touchMany(`${ppt}/templates/t${pad2(d)}`, 124);
    touch(`${ppt}/templates/t00/.DS_Store`);
    // 超出预算的部分：q06 再往下分一层（截断从第三层传到第一层）
    for (let q = 0; q < 6; q++) touchMany(`x-overflow/q${pad2(q)}`, 500);
    for (let s = 0; s < 10; s++) touchMany(`x-overflow/q06/s${pad2(s)}`, 677);
    for (let q = 7; q < 12; q++) touchMany(`x-overflow/q${pad2(q)}`, 40);
    touchMany('z-more', 3);
    touchMany('z-more/sub', 2);
  });

  afterAll(() => {
    fs.rmSync(bigRoot, { recursive: true, force: true });
  });

  it('定值：访问条目预算 20_000', () => {
    expect(SKILL_FILE_SCAN_MAX_ENTRIES).toBe(20_000);
  });

  // 用例 3：ppt-master 量级在预算内——计数精确、没有任何一行带 +
  it('ppt-master 量级（约 1.3 万个条目，templates/ 下 1.2 万个）：清单有界、计数精确、没有任何一行带 +', () => {
    const pptRoot = path.join(bigRoot, 'ppt-master');
    const lines = listBundledFiles(pptRoot).split('\n');
    expect(lines).toEqual([
      TITLE,
      // 目录在前：三个目录（各自带递归文件数）
      'references/（38）', // 直接子项 38 > 12：不展开
      'scripts/（360）',
      ...Array.from({ length: 6 }, (_, d) => `  mod${d}/（60）`),
      'templates/（12400）', // 直接子项 100 > 12：不展开
      // 文件在后
      'requirements.txt（12）',
    ]);
    // 没有截断：省略说明不出现（标题行里虽有「未列出」三个字，那是固定文案）
    expect(lines.some((line) => line.startsWith('（另有'))).toBe(false);
    expect(lines).toHaveLength(11);
    // 在预算内：每个目录的计数都是精确值，没有一行带 +
    expect(lines.filter((line) => line.endsWith('+）'))).toEqual([]);
    expect(expectDirectoryCounts(pptRoot, lines)).toBe(9); // references / scripts / mod0–5 / templates
  });

  // 用例 1：超预算的树
  it('超预算的树：预算用完后的目录计数是下界——渲染成（N+）并向祖先传播；预算内的兄弟目录仍精确、不带 +', () => {
    const lines = listBundledFiles(bigRoot).split('\n');
    expect(lines).toEqual([
      TITLE,
      // 排在超预算部分之前：计数精确
      'ppt-master/（12800）',
      '  references/（38）',
      '  scripts/（360）',
      '  templates/（12400）',
      '  SKILL.md（1）', // 子目录里的 SKILL.md 是附带文件，照列
      '  requirements.txt（12）',
      // 预算在 q06 的子目录里用完：q06 数到 6 × 677 = 4062 个（实际 6770），x-overflow 是下界
      // （3,000 + 4,062 = 7,062，实际 9,970）
      'x-overflow/（7062+）',
      '  q00/（500）',
      '  q01/（500）',
      '  q02/（500）',
      '  q03/（500）',
      '  q04/（500）',
      '  q05/（500）',
      '  q06/（4062+）',
      // 预算用完之后：一个目录都没读——下界从 0 起（q07–q11 实际各有 40 个文件）
      '  q07/（0+）',
      '  q08/（0+）',
      '  q09/（0+）',
      '  q10/（0+）',
      '  q11/（0+）',
      'z-more/（0+）', // 实际 5 个文件
    ]);
    // 逐行核对数字的含义：带 + 的是下界、不带 + 的是精确值（测试这边自己数实际文件数）
    expect(expectDirectoryCounts(bigRoot, lines)).toBe(18); // ppt-master、x-overflow、z-more + 它们展开的 15 个子目录
    // 下界确实小于实际值，而不是碰巧相等
    expect(countFiles(path.join(bigRoot, 'x-overflow'))).toBe(9_970);
    expect(countFiles(path.join(bigRoot, 'z-more'))).toBe(5);
  });

  // 用例 2：预算确实生效（等式式断言：读到的条目数、读了哪些目录）
  it('预算确实生效：访问条目数钳在预算附近（不超过预算 + 最后一个被读的目录的余量），没有把整棵树走完', () => {
    const readdirSpy = vi.spyOn(fs, 'readdirSync');

    listBundledFiles(bigRoot);

    // 每次 readdir 读到的条目数，按读取顺序
    const reads = readdirSpy.mock.results.map((result) => (result.value as string[]).length);
    const visited = reads.reduce((sum, n) => sum + n, 0);
    const last = reads[reads.length - 1]!;
    // 整棵树 22,914 个条目、136 个目录：只读了 125 个目录、访问了 20,000 个条目
    // （没读的 11 个：s06–s09、q07–q11、z-more 与它的子目录）
    expect(countAllEntries(bigRoot)).toBe(22_914);
    expect(reads).toHaveLength(125);
    expect(visited).toBe(20_000);
    expect(visited).toBeLessThan(22_914);
    // 读到预算用完才停，且最后一个目录是在预算之内开始读的——读完最多超出「这个目录的条目数」
    // （这个夹具恰好落在预算上；不等式对任意大小的目录都成立）
    expect(visited).toBeGreaterThanOrEqual(SKILL_FILE_SCAN_MAX_ENTRIES);
    expect(visited).toBeLessThanOrEqual(SKILL_FILE_SCAN_MAX_ENTRIES - 1 + last);
    expect(last).toBe(677); // 最后读的是 s05（677 个文件）
  });
});

describe('skill/bundled-files 访问条目预算：目录里逐个条目地用', () => {
  // 预算做成测试可注入的小值（__setSkillFileScanBudgetForTest），不必真建两万个文件。
  // 这里的根目录不放 SKILL.md、也不放点开头的条目（除特别说明的那条）——访问条目数就等于
  // lstatSync 的调用次数，断言可以写成等式。
  let root: string;

  /** 建 count 个 1 字节的文件：<prefix><三位序号>.txt（放进 dir） */
  function makeFiles(dir: string, prefix: string, count: number): void {
    fs.mkdirSync(dir, { recursive: true });
    for (let i = 0; i < count; i++) {
      fs.writeFileSync(path.join(dir, `${prefix}${String(i).padStart(3, '0')}.txt`), 'x');
    }
  }

  /** 这些文件在清单里的行（每个 1 字节） */
  function fileLines(prefix: string, count: number): string[] {
    return Array.from({ length: count }, (_, i) => `${prefix}${String(i).padStart(3, '0')}.txt（1）`);
  }

  /** 跑一次清单，顺带数文件系统调用：stat 是 lstatSync 的调用次数，reads 是 readdirSync 的调用次数 */
  function scan(): { lines: string[]; stat: number; reads: number } {
    const lstatSpy = vi.spyOn(fs, 'lstatSync');
    const readdirSpy = vi.spyOn(fs, 'readdirSync');
    const lines = listBundledFiles(root).split('\n');
    return { lines, stat: lstatSpy.mock.calls.length, reads: readdirSpy.mock.calls.length };
  }

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-skill-budget-small-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
    // 用完必须恢复，否则影响同一进程里的后续用例。注入口不存在（导入进来是 undefined）时用例正文
    // 已经红在同一个 TypeError 上——钩子里不再抛一次，否则外层删 skillDir 的钩子会被跳过、临时目录留在盘上
    if (typeof __setSkillFileScanBudgetForTest === 'function') __setSkillFileScanBudgetForTest(undefined);
  });

  it('平铺的大目录：预算用完后余下的条目不再 stat——访问条目数恰好钳在预算上，目录行是（N+）且 N ≤ 实际文件数', () => {
    __setSkillFileScanBudgetForTest(30);
    makeFiles(path.join(root, 'flat'), 'f', 100); // 100 个文件、没有子目录：直接子项 > 12，不会被展开
    const { lines, stat, reads } = scan();
    // 根的 1 个条目（flat）+ flat 里轮到的 29 个 = 30：一个不多、一个不少
    expect(stat).toBe(30);
    expect(stat).toBeLessThanOrEqual(30 + SKILL_DIR_EXPAND_CHILDREN);
    expect(reads).toBe(2); // 根与 flat 各读一次；余下 71 个条目没有再碰
    expect(lines).toEqual([TITLE, 'flat/（29+）']);
    // 下界 29 ≤ 实际文件数 100
    expect(countFiles(path.join(root, 'flat'))).toBe(100);
  });

  it('根目录自己平铺：顶层条目处理到预算用完，没处理的计入末行的 N（N = 没列出的 + 没处理的）', () => {
    __setSkillFileScanBudgetForTest(100);
    makeFiles(root, 'f', 200);
    const { lines, stat } = scan();
    // 处理到第 100 个条目就停（200 个条目没有逐个 stat）
    expect(stat).toBe(100);
    expect(lines).toHaveLength(80);
    // 行数上限照旧：标题 + 78 个条目
    expect(lines.slice(1, 79)).toEqual(fileLines('f', 78));
    // 没列出 22 个（处理了但排不下）+ 没处理 100 个
    expect(lines[79]).toBe('（另有 122 项未列出，用 readResource 列目录）');
  });

  it('根目录的条目没处理完时，清单没到 80 行也有末行说明（此时 N 只是没处理的）', () => {
    __setSkillFileScanBudgetForTest(40);
    makeFiles(root, 'f', 100);
    const { lines, stat } = scan();
    expect(stat).toBe(40);
    expect(lines).toEqual([TITLE, ...fileLines('f', 40), '（另有 60 项未列出，用 readResource 列目录）']);
  });

  it('直接子项 ≤ 12 的目录照常处理完、不受预算影响（超出预算的余量不超过 12），计数精确', () => {
    __setSkillFileScanBudgetForTest(4);
    makeFiles(path.join(root, 'small'), 'f', 12);
    const { lines, stat } = scan();
    // 根的 1 个条目 + small 的 12 个 = 13 = 预算 4 + 9
    expect(stat).toBe(13);
    expect(stat).toBeLessThanOrEqual(4 + SKILL_DIR_EXPAND_CHILDREN);
    expect(lines).toEqual([TITLE, 'small/（12）', ...fileLines('f', 12).map((line) => `  ${line}`)]);
  });

  it('预算恰好在大目录的最后一个条目上用完：不算截断（计数精确、不带 +）', () => {
    __setSkillFileScanBudgetForTest(14);
    makeFiles(path.join(root, 'flat'), 'f', 13); // 根 1 个 + flat 13 个 = 14
    expect(scan().lines).toEqual([TITLE, 'flat/（13）']);
  });

  it('目录里按名字升序处理：预算用完时留下的是名字靠前的条目（不取决于系统给的目录顺序）', () => {
    __setSkillFileScanBudgetForTest(14);
    // 15 个条目（> 12）：10 个点开头的排最前、各计一次访问；其后 a、b、c 与两个特殊名字——
    // 按清单的 UTF-16 码元序（compareEntries 用 `<` / `>`）U+10000 在 U+E000 之前（首码元 0xD800 <
    // 0xE000；与码点序相反），按 UTF-8 字节序（POSIX 上 readdirSync 的返回顺序）反之
    for (let i = 0; i < 10; i++) fs.writeFileSync(path.join(root, `.h${i}`), 'x');
    for (const name of ['a.txt', 'b.txt', 'c.txt', '\u{10000}.txt', '\uE000.txt']) {
      fs.writeFileSync(path.join(root, name), 'x');
    }
    const { lines } = scan();
    // 访问条目：10（点开头）+ a、b、c、U+10000 = 14 → U+E000.txt 没处理到
    expect(lines).toEqual([
      TITLE,
      'a.txt（1）',
      'b.txt（1）',
      'c.txt（1）',
      '\u{10000}.txt（1）',
      '（另有 1 项未列出，用 readResource 列目录）',
    ]);
  });

  it('条目没处理完的目录不展开子项（子项清单不完整），只给带 + 的计数', () => {
    __setSkillFileScanBudgetForTest(6);
    makeFiles(path.join(root, 'assets'), 'f', 20);
    makeFiles(root, 'x', 3);
    // 根 4 个条目 → 4；assets 读 20 个名字、只处理得到 2 个 → 6
    const { lines, stat } = scan();
    expect(stat).toBe(6);
    expect(lines).toEqual([TITLE, 'assets/（2+）', ...fileLines('x', 3)]);
  });

  it('根目录的条目没处理完、又一个都列不出来（处理到的那几个都是点开头的）：清单只有标题与末行说明', () => {
    __setSkillFileScanBudgetForTest(5);
    for (let i = 0; i < 10; i++) fs.writeFileSync(path.join(root, `.h${i}`), 'x'); // 排最前、各计一次访问
    makeFiles(root, 'f', 3);
    // 13 个条目：处理了 5 个点开头的就到预算 → 3 个文件没处理到。
    // 点开头的条目计访问、但不 stat——所以 stat 是 0 次（这条用例里访问条目数 ≠ stat 次数）
    const { lines, stat } = scan();
    expect(stat).toBe(0);
    expect(lines).toEqual([TITLE, '（另有 3 项未列出，用 readResource 列目录）']);
  });

  it('下界向祖先传播：第三层的平铺目录被截断，第二层、第一层的计数都带 +', () => {
    __setSkillFileScanBudgetForTest(10);
    makeFiles(path.join(root, 'top', 'mid', 'flat'), 'f', 40);
    // 根 1 → top 1 → mid 1 → flat 读 40 个名字、处理 7 个 → 10
    const { lines, stat } = scan();
    expect(stat).toBe(10);
    expect(lines).toEqual([TITLE, 'top/（7+）', '  mid/（7+）']);
    expect(expectDirectoryCounts(root, lines)).toBe(2);
  });
});

describe('模块纪律（源码读取锁）', () => {
  /** 取出全部 import / re-export 语句的模块说明符（先剥注释——注释里举例的 import 不算数） */
  function importSpecifiers(source: string): string[] {
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    const out: string[] = [];
    const statement = /(?:^|\n)\s*(?:import|export)\b[^;'"]*?from\s*['"]([^'"]+)['"]/g;
    const sideEffect = /(?:^|\n)\s*import\s*['"]([^'"]+)['"]/g;
    for (const re of [statement, sideEffect]) {
      for (const m of code.matchAll(re)) out.push(m[1]!);
    }
    return out;
  }

  it('叶子约束：bundled-files.ts 只依赖 node:fs / node:path（不 import skill/ 其它模块、agent/、electron）', () => {
    const source = fs.readFileSync(MODULE_SRC, 'utf8');
    const specifiers = importSpecifiers(source);
    // 解析自检：认得 node 内建这两条，防止解析失效后「零语句恒绿」
    expect(specifiers).toContain('node:fs');
    expect(specifiers).toContain('node:path');
    expect(specifiers.filter((s) => !['node:fs', 'node:path'].includes(s))).toEqual([]);
    // 动态加载与 CommonJS require 同样算运行时依赖
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    expect(code).not.toMatch(/\brequire\(/);
    expect(code).not.toMatch(/\bimport\(/);
  });
});
