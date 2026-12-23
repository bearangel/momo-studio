// electron/tests/skill/loader.test.ts
//
// parseSkillMd 单元测试：frontmatter 解析、必填字段校验、缺省值填充。
//
// readSkillResource（readResource 的 Layer 3，设计 2026-12-22 §6.6）：全部用真实临时目录造文件
// （fs.mkdtempSync），零 mock——列目录、二进制嗅探、大文本截断都对真实文件系统与真实字节断言。
// 锁的东西：
//   - 列目录：path 是目录（或以 / 结尾）→ 一层清单，与 loadSkill 清单同一种条目写法、不展开子项；
//     目录在前、名字升序；跳过点开头的条目与符号链接；上限 200，超出注明「另有 N 项」；
//     递归文件数受访问条目预算约束（下界写成（N+））
//   - 空目录（或条目全是点开头的 / 符号链接被跳过）→ 一行「（空目录）」，与空文件的空串区分开；
//     读不了的目录不报成「（空目录）」，照旧抛 fs 的错误
//   - 路径不存在 → 目录形态「目录不存在：<相对路径>」、文件形态「文件不存在：<相对路径>」；
//     其它 I/O 错误（EACCES 等）照旧原样抛出
//   - 二进制：前 8KB 含 NUL → 只返回大小与绝对路径；窗口两端的边界（第 8192 / 8193 个字节）各锁一条
//   - 大文本：超过 256KB 截断到 256KB 并注明总大小；恰好 256KB 不截断；截断点退到 UTF-8 字符边界；
//     行尾不归一
//   - 小文本：与 readFileSync(path, 'utf-8') 逐字相同（既有行为）
//   - 越界：文件形态与目录形态都先过越界校验，再谈列目录 / 读文件；技能目录内的符号链接照常跟随
//
// 定值（256KB / 8KB / 200）在用例里写字面量、不读生产常量——读了常量，「把上限改成别的数」的变异就存活了。

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { __setSkillFileScanBudgetForTest } from '../../src/main/skill/bundled-files';
import {
  SKILL_DIR_LIST_MAX,
  SKILL_RESOURCE_MAX_BYTES,
  parseSkillMd,
  readSkillResource,
} from '../../src/main/skill/loader';

const VALID_SKILL_MD = `---
name: code-review-workflow
description: 执行标准的代码审查流程
version: 1.0.0
allowedTools:
  - read_file
  - write_file
tags:
  - code-review
  - security
---

# 代码审查工作流

## 步骤
1. 读取代码文件
2. 检查安全漏洞
3. 输出审查报告
`;

describe('skill/loader', () => {
  it('parseSkillMd 解析 frontmatter + body', () => {
    const def = parseSkillMd(VALID_SKILL_MD, '/cache/code-review');
    // v2.11 slug 语义统一：slug = 目录名（与 listInstalled 同约），name = frontmatter 展示名
    expect(def.slug).toBe('code-review');
    expect(def.name).toBe('code-review-workflow');
    expect(def.description).toBe('执行标准的代码审查流程');
    expect(def.version).toBe('1.0.0');
    expect(def.allowedTools).toEqual(['read_file', 'write_file']);
    expect(def.tags).toEqual(['code-review', 'security']);
    expect(def.cachePath).toBe('/cache/code-review');
    expect(def.id).toBeTruthy();
    expect(def.body).toContain('# 代码审查工作流');
    expect(def.body).toContain('读取代码文件');
  });

  it('CRLF 行尾同样可解析（Windows 检出 / 用户自建技能）', () => {
    // 回归锁：core.autocrlf=true 的检出与 Windows 编辑器保存的 SKILL.md 都是 CRLF；
    // 正则按 \n 切分曾直接判「缺少 frontmatter」——插件装上但技能列表空。
    const crlf = VALID_SKILL_MD.replace(/\n/g, '\r\n');
    const def = parseSkillMd(crlf, '/cache/code-review');
    expect(def.slug).toBe('code-review');
    expect(def.name).toBe('code-review-workflow');
    expect(def.description).toBe('执行标准的代码审查流程');
    expect(def.allowedTools).toEqual(['read_file', 'write_file']);
    expect(def.body).toContain('# 代码审查工作流');
    // 正文里不得残留 CR（归一后与 LF 版本等价）
    expect(def.body).not.toContain('\r');
  });

  it('缺少 version 时默认 1.0.0', () => {
    const md = `---
name: no-version
description: 无版本声明
---
正文`;
    const def = parseSkillMd(md, '/cache');
    expect(def.version).toBe('1.0.0');
    expect(def.allowedTools).toEqual([]);
    expect(def.tags).toEqual([]);
  });

  it('缺少 frontmatter 抛错', () => {
    expect(() => parseSkillMd('just markdown', '/cache')).toThrow('frontmatter');
  });

  it('缺少 name 抛错', () => {
    const bad = `---
description: test
---
body`;
    expect(() => parseSkillMd(bad, '/cache')).toThrow('name');
  });

  it('缺少 description 抛错', () => {
    const bad = `---
name: has-name
---
body`;
    expect(() => parseSkillMd(bad, '/cache')).toThrow('description');
  });
});

// ──────────────────────────────────────────────────────────────────────────
// readSkillResource
// ──────────────────────────────────────────────────────────────────────────

/** 技能根目录的 SKILL.md（技能目录夹具每次都带） */
const SKILL_MD = '---\nname: demo-skill\ndescription: 演示\n---\n# 正文\n';
/** SKILL.md 在清单里的那一行（字节数取自夹具本身） */
const SKILL_MD_LINE = `SKILL.md（${Buffer.byteLength(SKILL_MD)}）`;
/** 截断注明的起始标记（内容与注明之间隔一个空行） */
const NOTE_MARKER = '\n\n…（文件共 ';

let tmp: string;
let skillDir: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-skill-loader-'));
  skillDir = path.join(tmp, 'demo-skill');
  fs.mkdirSync(skillDir);
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), SKILL_MD);
});

afterEach(() => {
  // 用完必须恢复，否则会影响同一进程里的后续用例
  __setSkillFileScanBudgetForTest(undefined);
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** 在技能目录下写一个文件（相对路径，可带子目录）；返回绝对路径 */
function write(relative: string, content: string | Buffer): string {
  const full = path.join(skillDir, relative);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  return full;
}

/** readResource 的返回（path 相对技能目录） */
function read(resourcePath: string): string {
  return readSkillResource(skillDir, resourcePath);
}

/** 把截断后的内容与末尾的注明分开；没有注明时本函数自己先红 */
function splitNote(result: string): { content: string; note: string } {
  const idx = result.lastIndexOf(NOTE_MARKER);
  expect(idx, '返回串里没有截断注明').toBeGreaterThan(0);
  return { content: result.slice(0, idx), note: result.slice(idx + 2) };
}

/** 截断注明的全文（文件共 size 字节） */
function noteOf(size: number): string {
  return `…（文件共 ${size} 字节，已截断；需要更多用 bash 分段读取）`;
}

/** 调用 fn 并返回它抛出的错误的 message；没抛时本函数自己先红 */
function thrownMessage(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    return (err as NodeJS.ErrnoException).message;
  }
  throw new Error('期望抛错，却没有抛');
}

// root 不受权限位约束、Windows 的 chmod 不挡读——这两种环境下「读不了的文件」那条用例的前提不成立
const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;

describe('skill/loader readSkillResource（readResource 的 Layer 3）', () => {
  it('path 是目录 → 一层清单：目录在前、各组名字升序（码点序）、目录带递归文件数、文件带字节数；只列一层、不展开', () => {
    write('zz.md', '# zz\n'); // 5 字节
    write('aa.txt', '中文'); // 6 字节——字节数，不是字符数
    write('Zed.md', 'zz');
    write('a10.txt', 'x');
    write('a2.txt', 'x');
    write('scripts/run.py', 'print(1)\n'); // 9 字节
    write('scripts/nested/util.py', 'x'); // scripts 递归 2 个文件
    write('refs/a.md', '12'); // 2 字节
    write('Alpha/b.md', 'b');
    write('zeta/c.md', 'c');
    write('only-hidden/.keep', 'x'); // 只有隐藏条目撑着的目录：递归文件数 0

    // 技能根目录（path 为空）：目录在前、各组内按码点序；SKILL.md 是目录里真实存在的文件，照列
    expect(read('').split('\n')).toEqual([
      'Alpha/（1）',
      'only-hidden/（0）',
      'refs/（1）',
      'scripts/（2）',
      'zeta/（1）',
      SKILL_MD_LINE,
      'Zed.md（2）',
      'a10.txt（1）',
      'a2.txt（1）',
      'aa.txt（6）',
      'zz.md（5）',
    ]);
    // 子目录：只列这一层——嵌套目录只给计数，不再像 loadSkill 清单那样把子项缩进列出
    expect(read('scripts').split('\n')).toEqual(['nested/（1）', 'run.py（9）']);
    // 子目录里的 SKILL.md 是普通文件，照列
    write('refs/SKILL.md', 'x');
    expect(read('refs').split('\n')).toEqual(['SKILL.md（1）', 'a.md（2）']);
  });

  it('列目录跳过点开头的条目（.sha256 / .DS_Store / .git / .venv）：不列、不计入递归文件数', () => {
    write('.sha256', 'abc');
    write('.DS_Store', 'x');
    write('.git/config', 'x');
    write('.hidden.md', 'x');
    write('scripts/.venv/lib.py', 'x');
    write('scripts/real.py', 'x');
    write('only-hidden/.keep', 'x');
    expect(read('').split('\n')).toEqual(['only-hidden/（0）', 'scripts/（1）', SKILL_MD_LINE]);
  });

  it.skipIf(process.platform === 'win32')(
    '列目录不列符号链接（文件 / 目录 / 悬空）、不计入递归文件数；指向目录的链接也不跟',
    () => {
      write('real.txt', 'x');
      write('scripts/real.py', 'x');
      fs.symlinkSync(path.join(skillDir, 'real.txt'), path.join(skillDir, 'a-link.txt'));
      fs.symlinkSync(path.join(skillDir, 'nowhere'), path.join(skillDir, 'b-dangling')); // 悬空
      fs.symlinkSync(path.join(skillDir, 'scripts'), path.join(skillDir, 'c-linkdir')); // 指向目录
      fs.symlinkSync('..', path.join(skillDir, 'scripts', 'up')); // 指回技能根目录（跟了会成环）
      fs.symlinkSync('real.py', path.join(skillDir, 'scripts', 'alias.py'));
      // 条目全是符号链接的目录：链接被跳过后同样算空
      fs.mkdirSync(path.join(skillDir, 'links-only'));
      fs.symlinkSync(
        path.join(skillDir, 'real.txt'),
        path.join(skillDir, 'links-only', 'a-link.txt'),
      );
      expect(read('').split('\n')).toEqual([
        'links-only/（0）',
        'scripts/（1）',
        SKILL_MD_LINE,
        'real.txt（1）',
      ]);
      expect(read('scripts').split('\n')).toEqual(['real.py（1）']);
      expect(read('links-only')).toBe('（空目录）');
    },
  );

  it('空目录 → 返回一行「（空目录）」，不抛（与空文件的空串区分开）；只有一个点开头条目的目录同样算空', () => {
    // 真正的空目录
    fs.mkdirSync(path.join(skillDir, 'empty'));
    expect(read('empty')).toBe('（空目录）');
    expect(read('empty/')).toBe('（空目录）');
    // 只有一个点开头的条目：条目被跳过后没有可列的
    write('dot-only/.keep', 'x');
    expect(read('dot-only')).toBe('（空目录）');
    // 对照：空文件是空串——两种「空」在返回上分得开
    write('empty.txt', '');
    expect(read('empty.txt')).toBe('');
  });

  it.skipIf(process.platform === 'win32' || isRoot)(
    '读不了的目录不报成「（空目录）」：权限等 I/O 错误照旧原样抛出（EACCES）',
    () => {
      const locked = path.join(skillDir, 'locked');
      write('locked/secret.md', 'secret');
      fs.chmodSync(locked, 0o000);
      try {
        const message = thrownMessage(() => read('locked/'));
        expect(message).toMatch(/^EACCES/);
        expect(message).not.toContain('空目录');
        expect(message).not.toContain('secret');
      } finally {
        fs.chmodSync(locked, 0o700);
      }
    },
  );

  it('定值：单文件上限 256KB、列目录上限 200 项', () => {
    expect(SKILL_RESOURCE_MAX_BYTES).toBe(256 * 1024);
    expect(SKILL_DIR_LIST_MAX).toBe(200);
  });

  it('上限 200：恰好 200 项全列、不注明；201 项停在 200 并加一行「（另有 1 项）」', () => {
    /** 在 scripts/ 下建 count 个 1 字节文件 f000.txt …（先清掉上一轮的） */
    const makeFiles = (count: number): void => {
      fs.rmSync(path.join(skillDir, 'scripts'), { recursive: true, force: true });
      for (let i = 0; i < count; i++) write(`scripts/f${String(i).padStart(3, '0')}.txt`, 'x');
    };
    /** 这些文件在清单里的行（每个 1 字节） */
    const fileLines = (count: number): string[] =>
      Array.from({ length: count }, (_, i) => `f${String(i).padStart(3, '0')}.txt（1）`);

    makeFiles(200);
    const exact = read('scripts');
    expect(exact.split('\n')).toEqual(fileLines(200));
    expect(exact).not.toContain('另有');

    makeFiles(201);
    expect(read('scripts').split('\n')).toEqual([...fileLines(200), '（另有 1 项）']);

    makeFiles(205);
    // 以 / 结尾的 path 走同一个分支
    expect(read('scripts/').split('\n')).toEqual([...fileLines(200), '（另有 5 项）']);
  });

  it('上限按清单顺序截断：目录与 SKILL.md 都占名额，停在 200 时没列的是名字靠后的', () => {
    // 根目录：1 个目录 + SKILL.md + 200 个文件 = 202 项 → 列出目录、SKILL.md 与前 198 个文件
    write('pack/.keep', 'x'); // 递归文件数 0（点开头的条目不计）
    for (let i = 0; i < 200; i++) write(`f${String(i).padStart(3, '0')}.txt`, 'x');
    const lines = read('').split('\n');
    expect(lines).toHaveLength(201);
    expect(lines.slice(0, 3)).toEqual(['pack/（0）', SKILL_MD_LINE, 'f000.txt（1）']);
    expect(lines[199]).toBe('f197.txt（1）');
    expect(lines[200]).toBe('（另有 2 项）');
  });

  it('递归文件数受访问条目预算约束（与 loadSkill 清单同一套扫描）：超预算的目录计数是下界，写成（N+）', () => {
    __setSkillFileScanBudgetForTest(10);
    for (let i = 0; i < 100; i++) write(`big/f${String(i).padStart(3, '0')}.txt`, 'x');
    // 根的 2 个条目（SKILL.md、big）+ big 里轮到的 8 个 = 10 → big 只数到 8 个文件（实际 100 个）
    expect(read('').split('\n')).toEqual(['big/（8+）', SKILL_MD_LINE]);
  });

  it('被列的目录自己超预算：这一层没处理到的条目也计入「另有 N 项」', () => {
    __setSkillFileScanBudgetForTest(300);
    for (let i = 0; i < 1000; i++) write(`flat/f${String(i).padStart(4, '0')}.txt`, 'x');
    // flat 是扫描根：处理到第 300 个名字预算用完——列前 200 个，没列的 100 个 + 没处理的 700 个 = 800
    const lines = read('flat').split('\n');
    expect(lines).toHaveLength(201);
    expect(lines[199]).toBe('f0199.txt（1）');
    expect(lines[200]).toBe('（另有 800 项）');
  });

  it("path 为空 / '.' / 以 / 结尾 → 当目录处理：返回该目录的一层清单", () => {
    write('refs/a.md', '12');
    write('scripts/run.py', 'x');
    const root = ['refs/（1）', 'scripts/（1）', SKILL_MD_LINE].join('\n');
    // 技能根目录
    expect(read('')).toBe(root);
    expect(read('.')).toBe(root);
    expect(read('./')).toBe(root);
    // 子目录：带不带结尾的斜杠、带不带 ./ 前缀，同一个结果
    expect(read('scripts')).toBe('run.py（1）');
    expect(read('scripts/')).toBe('run.py（1）');
    expect(read('./scripts/')).toBe('run.py（1）');
  });

  it('目录不存在 → 抛「目录不存在：<相对路径>」', () => {
    expect(() => read('nope/')).toThrow('目录不存在：nope/');
    // 连父目录都没有
    expect(() => read('a/b/c/')).toThrow('目录不存在：a/b/c/');
    // 目录形态的路径解析到了一个文件：同样没有这样的目录
    expect(() => read('SKILL.md/')).toThrow('目录不存在：SKILL.md/');
  });

  it('文件形态的不存在路径 → 抛「文件不存在：<相对路径>」（父目录在不在都一样），不再是 Node 的英文 ENOENT', () => {
    write('refs/a.md', 'x');
    const message = thrownMessage(() => read('refs/nope.md'));
    expect(message).toBe('文件不存在：refs/nope.md');
    expect(message).not.toMatch(/ENOENT/);
    expect(() => read('nope.md')).toThrow('文件不存在：nope.md');
    // 连父目录都没有：同样是文件不存在（与目录形态的「目录不存在」对称）
    expect(() => read('refs/nope/nope.md')).toThrow('文件不存在：refs/nope/nope.md');
  });

  it.skipIf(process.platform === 'win32' || isRoot)(
    '不是「不存在」的 I/O 错误不包装：读不了的文件照旧抛 fs 的 EACCES',
    () => {
      const locked = write('locked.md', 'secret');
      fs.chmodSync(locked, 0o000);
      try {
        const message = thrownMessage(() => read('locked.md'));
        expect(message).toMatch(/^EACCES/);
        expect(message).not.toContain('文件不存在');
        expect(message).not.toContain('secret');
      } finally {
        fs.chmodSync(locked, 0o700);
      }
    },
  );

  // 终审修复波 E3（台账 L202 / M7）：回退到父目录那一步的 catch 此前吞掉一切错误——祖先目录不可检索
  // （EACCES）也被报成「文件不存在」。只有 ENOENT / ENOTDIR 才是「不存在」，其余原样重抛
  it.skipIf(process.platform === 'win32' || isRoot)(
    '祖先目录不可检索（chmod 000）→ 原样抛 fs 的 EACCES，不报「文件不存在」',
    (ctx) => {
      const dir = path.join(skillDir, 'locked-dir');
      write('locked-dir/sub/f.md', 'secret');
      fs.chmodSync(dir, 0o000);
      try {
        // 守卫：非 Windows、非 root 但权限位不生效的环境（个别 CI 文件系统 / 安全软件）——chmod 之后
        // 再探一次可检索性，还能穿过去就 skip，不硬红
        let traversable = true;
        try {
          fs.statSync(path.join(dir, 'sub', 'f.md'));
        } catch {
          traversable = false;
        }
        if (traversable) {
          ctx.skip();
          return;
        }
        // 目录形态与文件形态都一样：回退到父目录（realpath）拿 EACCES → 原样重抛
        for (const rel of ['locked-dir/sub/f.md', 'locked-dir/sub/']) {
          const message = thrownMessage(() => read(rel));
          expect(message, rel).toMatch(/^EACCES/);
          expect(message, rel).not.toContain('不存在');
          expect(message, rel).not.toContain('secret');
        }
      } finally {
        fs.chmodSync(dir, 0o700);
      }
    },
  );

  it('二进制（前 8KB 含 NUL）→ 返回大小与绝对路径，不含文件内容', () => {
    // PNG 签名 + IHDR 块头（长度字段里就有 NUL）
    const png = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]),
      Buffer.from('IHDRBINARY-MARKER'),
    ]);
    const full = write('assets/logo.png', png);
    const res = read('assets/logo.png');
    expect(res).toBe(
      `[二进制文件] assets/logo.png（${png.length} 字节）——未读取内容；用 bash 处理，绝对路径：${full}`,
    );
    expect(res).not.toContain('BINARY-MARKER');
    // 提示里的绝对路径指向真实文件（模型拿它去写 bash 命令）
    const abs = res.slice(res.lastIndexOf('绝对路径：') + '绝对路径：'.length);
    expect(fs.statSync(abs).isFile()).toBe(true);
    expect(fs.readFileSync(abs)).toEqual(png);
  });

  it('嗅探窗口是前 8KB：NUL 在第 8192 个字节（窗口内最后一个）→ 二进制；在第 8193 个字节（窗口外第一个）→ 按文本读', () => {
    const lastInWindow = Buffer.alloc(8192, 0x61);
    lastInWindow[8191] = 0;
    write('a.bin', lastInWindow);
    expect(read('a.bin')).toBe(
      `[二进制文件] a.bin（8192 字节）——未读取内容；用 bash 处理，绝对路径：${path.join(skillDir, 'a.bin')}`,
    );

    const firstOutWindow = Buffer.alloc(8193, 0x61);
    firstOutWindow[8192] = 0;
    write('b.txt', firstOutWindow);
    expect(read('b.txt')).toBe(firstOutWindow.toString('utf8'));
  });

  it('二进制判定只看开头：NUL 在第 0 个字节 → 二进制；空文件与没有 NUL 的大文本 → 不是二进制', () => {
    write('zero.bin', Buffer.from([0x00, 0x01, 0x02]));
    expect(read('zero.bin')).toBe(
      `[二进制文件] zero.bin（3 字节）——未读取内容；用 bash 处理，绝对路径：${path.join(skillDir, 'zero.bin')}`,
    );

    write('empty.txt', '');
    expect(read('empty.txt')).toBe('');

    // 300KB 文本、没有 NUL：走大文本分支
    write('big.txt', 'x'.repeat(300_000));
    const { content, note } = splitNote(read('big.txt'));
    expect(content).toBe('x'.repeat(256 * 1024));
    expect(note).toBe(noteOf(300_000));
  });

  it('二进制判定先于大文本截断：超过 256KB 的二进制只返回提示，大小是整个文件的字节数', () => {
    const big = Buffer.alloc(300_000, 0x41);
    big[5] = 0;
    write('assets/big.pptx', big);
    expect(read('assets/big.pptx')).toBe(
      `[二进制文件] assets/big.pptx（300000 字节）——未读取内容；用 bash 处理，绝对路径：${path.join(skillDir, 'assets', 'big.pptx')}`,
    );
  });

  it('大文本超过 256KB → 只返回前 256KB 并注明总大小；恰好 256KB 不截断、不注明', () => {
    const exact = 'x'.repeat(256 * 1024);
    write('big.txt', exact);
    expect(read('big.txt')).toBe(exact);

    write('big.txt', `${exact}y`);
    expect(read('big.txt')).toBe(`${exact}\n\n${noteOf(256 * 1024 + 1)}`);

    const huge = 'line\n'.repeat(100_000); // 500_000 字节
    write('huge.txt', huge);
    const { content, note } = splitNote(read('huge.txt'));
    expect(content).toBe(huge.slice(0, 256 * 1024));
    expect(note).toBe(noteOf(500_000));
  });

  it('截断后的内容行尾不归一（既有行为：按 UTF-8 原样解码）', () => {
    const crlf = 'ab\r\n'.repeat(100_000); // 400_000 字节；256KB = 4 × 65536，切在「ab\r\n」的边界上
    write('crlf.txt', crlf);
    const { content, note } = splitNote(read('crlf.txt'));
    expect(content).toBe(crlf.slice(0, 256 * 1024));
    expect(content).toContain('\r\n');
    expect(note).toBe(noteOf(400_000));
  });

  it('截断点不在多字节字符中间：文件由重复的 3 字节字符构成，256KB 处正好切在字符中间（返回串不含 U+FFFD）', () => {
    // 262144 = 3 × 87381 + 1：上限落在一个「中」的第 1 个字节之后——不回退的话末尾是半个字符（U+FFFD）
    write('zh.txt', '中'.repeat(100_000)); // 300_000 字节
    const res = read('zh.txt');
    expect(res).not.toContain('\uFFFD');
    const { content, note } = splitNote(res);
    expect(content).toBe('中'.repeat(87_381));
    expect(note).toBe(noteOf(300_000));
  });

  it('截断正好落在字符边界上时不回退（多退一个字符也是错）', () => {
    // 87381 个「中」是 262143 字节，再补 1 个 ASCII 字符：前 256KB 恰好在字符边界上结束
    const heads = `${'中'.repeat(87_381)}x`;
    expect(Buffer.byteLength(heads, 'utf8')).toBe(256 * 1024);
    write('edge.txt', `${heads}尾巴尾巴`);
    const { content, note } = splitNote(read('edge.txt'));
    expect(content).toBe(heads);
    expect(note).toBe(noteOf(256 * 1024 + 12));
  });

  it('截断不切在多字节字符中间：2 / 3 / 4 字节字符 × 边界落在字符第 1–N 个字节之后（独立口径：按码点退到放得进上限）', () => {
    for (const ch of ['é', '中', '😀']) {
      // 最后一种（inside = 字符的字节数）是恰好切在字符边界上：不该回退
      for (let inside = 1; inside <= Buffer.byteLength(ch, 'utf8'); inside += 1) {
        // 上限边界落在这个字符的第 inside 个字节之后
        const content = `${'x'.repeat(256 * 1024 - inside)}${ch}尾巴`;
        // 不能按 UTF-16 单元切（emoji 是两个单元），一个码点一个码点地退
        const codePoints = [...content];
        let expected = content;
        while (Buffer.byteLength(expected, 'utf8') > 256 * 1024) {
          codePoints.pop();
          expected = codePoints.join('');
        }
        write('edge.txt', content);
        const res = read('edge.txt');
        const label = `${JSON.stringify(ch)}（${Buffer.byteLength(ch)} 字节），边界在其第 ${inside} 字节后`;
        expect(res.startsWith(`${expected}\n\n${noteOf(Buffer.byteLength(content))}`), label).toBe(
          true,
        );
        expect(expected.endsWith('\uFFFD'), label).toBe(false);
      }
    }
  });

  it('小文本 → 返回纯内容（既有行为：与 readFileSync(path, "utf-8") 逐字相同）', () => {
    const cases: Array<[string, string]> = [
      ['普通文本（含多字节）', '# 检查清单\n- 项A\n'],
      ['CRLF 行尾原样（不归一）', '---\r\nname: x\r\n---\r\n正文\r\n'],
      ['BOM 原样保留', '\uFEFF# 带 BOM\n'],
      ['空文件', ''],
      ['制表符与其它控制字符（不是 NUL）', '\t\x01\x02\x7f\n'],
      ['恰好装满嗅探窗口（8KB、没有 NUL）', 'a'.repeat(8192)],
      ['嗅探窗口再多 1 个字节', 'a'.repeat(8193)],
      ['恰好 256KB', 'x'.repeat(256 * 1024)],
    ];
    for (const [label, content] of cases) {
      const full = write('refs/a.md', content);
      // 改动前的实现就是 readFileSync(fullPath, 'utf-8')——以它为对照
      expect(read('refs/a.md'), label).toBe(fs.readFileSync(full, 'utf-8'));
      expect(read('./refs/a.md'), label).toBe(content);
    }
    // 不是 UTF-8 的文本（Latin-1 的 é 与 GBK 的「中文」）：不含 NUL，照旧按 UTF-8 解码、非法字节落成
    // U+FFFD。以 readFileSync 为对照，并确认对照自身解出了替换字符（否则这条等式锁不住解码行为）
    const nonUtf8 = Buffer.from([0x66, 0xe9, 0x6f, 0x20, 0xd6, 0xd0, 0xce, 0xc4]);
    const full = write('refs/non-utf8.md', nonUtf8);
    const decoded = fs.readFileSync(full, 'utf-8');
    expect(decoded).toContain('\uFFFD');
    expect(read('refs/non-utf8.md')).toBe(decoded);
  });

  it('越界（../ 与绝对路径）仍然拒绝：文件形态与目录形态都先过越界校验，再谈列目录 / 读文件', () => {
    // 在技能目录之外放一个诱饵，验证穿越读不到它、也列不出它
    const secretDir = path.join(tmp, 'secret');
    fs.mkdirSync(secretDir);
    fs.writeFileSync(path.join(secretDir, 'passwd'), 'root:x:0:0');

    // 文件形态（既有行为）
    expect(() => read('../secret/passwd')).toThrow('资源路径越界');
    expect(() => read(path.join(secretDir, 'passwd'))).toThrow('资源路径越界');
    // 目录形态：../ 与绝对路径、带不带结尾的斜杠都不列目录
    expect(() => read('../secret/')).toThrow('资源路径越界');
    expect(() => read('../secret')).toThrow('资源路径越界');
    expect(() => read(`${secretDir}${path.sep}`)).toThrow('资源路径越界');
    expect(() => read(secretDir)).toThrow('资源路径越界');
    // 目标不存在也先过校验：父目录在且越界 → 报「越界」，不报「目录不存在」/ ENOENT
    expect(() => read('../nope/')).toThrow('资源路径越界');
    expect(() => read('../secret/nope/')).toThrow('资源路径越界');
    expect(() => read('../secret/nope')).toThrow('资源路径越界');
    expect(() => read(path.join(secretDir, 'nope'))).toThrow('资源路径越界');
    // 父目录也不在：校验没有可校验的对象——什么都没列、没读，只是文案不是「越界」
    // （目录形态报「目录不存在」，文件形态报「文件不存在」）
    expect(() => read('../nope/x/')).toThrow('目录不存在：../nope/x/');
    expect(() => read('../nope/x.md')).toThrow('文件不存在：../nope/x.md');
  });

  it.skipIf(process.platform === 'win32')('指向技能目录外的符号链接（文件 / 目录）同样拒绝', () => {
    const secretDir = path.join(tmp, 'secret');
    fs.mkdirSync(secretDir);
    fs.writeFileSync(path.join(secretDir, 'passwd'), 'root:x:0:0');
    fs.symlinkSync(path.join(secretDir, 'passwd'), path.join(skillDir, 'link.md'));
    fs.symlinkSync(secretDir, path.join(skillDir, 'linkdir'), 'dir');

    expect(() => read('link.md')).toThrow('资源路径越界');
    expect(() => read('linkdir/')).toThrow('资源路径越界');
    expect(() => read('linkdir/passwd')).toThrow('资源路径越界');
    // 链接目录下不存在的路径：按父目录（链接的真实目标）判
    expect(() => read('linkdir/nope/')).toThrow('资源路径越界');
  });

  it.skipIf(process.platform === 'win32')(
    '技能目录内的符号链接照常跟随（既有行为：链接文件读内容、链接目录列清单）',
    () => {
      write('real.md', '真实内容\n');
      write('pack/a.md', 'x');
      fs.symlinkSync(path.join(skillDir, 'real.md'), path.join(skillDir, 'alias.md'));
      fs.symlinkSync(path.join(skillDir, 'pack'), path.join(skillDir, 'pack-link'), 'dir');

      expect(read('alias.md')).toBe('真实内容\n');
      expect(read('pack-link')).toBe('a.md（1）');
    },
  );
});
