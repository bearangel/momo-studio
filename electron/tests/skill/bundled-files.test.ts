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
//   - ppt-master 量级的技能包（约 1.3 万个文件）：清单有界、计数准确、只扫一遍
//   - 叶子约束：bundled-files.ts 只依赖 node:fs / node:path
//
// 定值（80 / 12 / 各句文案）在用例里写字面量、不读生产常量——读了常量，「把上限改成
// 别的数」的变异就存活了。

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  SKILL_DIR_EXPAND_CHILDREN,
  SKILL_FILE_LIST_MAX_LINES,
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

  it('ppt-master 量级（约 1.3 万个文件，templates/ 下 1.2 万个）：清单有界、计数准确、只扫一遍', () => {
    // 布局照设计稿 §6.5 的样本：references 38 个、scripts 6 个子目录共 360 个、
    // templates 100 个子目录共 12400 个、根下一个 requirements.txt
    const REFS = 38;
    const SCRIPT_DIRS = 6;
    const FILES_PER_SCRIPT_DIR = 60;
    const TEMPLATE_DIRS = 100;
    const FILES_PER_TEMPLATE_DIR = 124;
    for (let i = 0; i < REFS; i++) write(`references/r${pad2(i)}.md`, 'x');
    for (let d = 0; d < SCRIPT_DIRS; d++) {
      for (let i = 0; i < FILES_PER_SCRIPT_DIR; i++) write(`scripts/mod${d}/s${i}.py`, 'x');
    }
    for (let d = 0; d < TEMPLATE_DIRS; d++) {
      for (let i = 0; i < FILES_PER_TEMPLATE_DIR; i++) {
        write(`templates/t${pad2(d)}/slide${i}.svg`, 'x');
      }
    }
    write('requirements.txt', 'python-pptx\n'); // 12 字节

    // 「只扫一遍」的锁：文件系统调用次数不超过条目数（每个条目至多 stat 一次、
    // 每个目录读一次）——重复扫描会让 loadSkill 在运行时子进程里卡住事件循环。
    // readdir 的次数写成等式：顺带证明桩确实拦到了生产模块的调用（lstat 那条是
    // 上界，桩没拦到时会恒绿）。
    const filesTotal = REFS + SCRIPT_DIRS * FILES_PER_SCRIPT_DIR + TEMPLATE_DIRS * FILES_PER_TEMPLATE_DIR + 1;
    const dirsTotal = 1 + 1 + (1 + SCRIPT_DIRS) + (1 + TEMPLATE_DIRS); // 根 + references + scripts 族 + templates 族
    const lstatSpy = vi.spyOn(fs, 'lstatSync');
    const readdirSpy = vi.spyOn(fs, 'readdirSync');

    const lines = listLines();

    expect(readdirSpy.mock.calls.length).toBe(dirsTotal);
    expect(lstatSpy.mock.calls.length).toBeLessThanOrEqual(filesTotal + dirsTotal);
    expect(lines).toEqual([
      TITLE,
      // 目录在前：三个目录（各自带递归文件数）
      `references/（${REFS}）`, // 直接子项 38 > 12：不展开
      `scripts/（${SCRIPT_DIRS * FILES_PER_SCRIPT_DIR}）`,
      ...Array.from({ length: SCRIPT_DIRS }, (_, d) => `  mod${d}/（${FILES_PER_SCRIPT_DIR}）`),
      `templates/（${TEMPLATE_DIRS * FILES_PER_TEMPLATE_DIR}）`, // 直接子项 100 > 12：不展开
      // 文件在后
      'requirements.txt（12）',
    ]);
    // 没有截断：省略说明不出现（标题行里虽有「未列出」三个字，那是固定文案）
    expect(lines.some((line) => line.startsWith('（另有'))).toBe(false);
    expect(lines).toHaveLength(11);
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
