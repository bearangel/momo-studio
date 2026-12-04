// electron/tests/skill/content.test.ts
//
// 技能内容读取（技能库界面优化设计 2026-12-04 §6.7）：读 SKILL.md、列附属文件。
// 纯 fs——真实临时目录、零 mock、不碰库。
//   - 正常解析 / 缺 frontmatter / 超上限截断 / 目录不存在（任务书四条）
//   - frontmatter 解析不出时一律 null 且 body = 全文；其余字段类型不对时归一
//   - 截断不切在多字节字符中间；恰好 256 KB 不截断
//   - 文件清单：排序、跳过、不跟随符号链接、300 条上限
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  SKILL_FILES_MAX,
  SKILL_MD_MAX_BYTES,
  readSkillContent,
} from '../../src/main/skill/content';

let tmp: string;
let dir: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-skill-content-'));
  dir = path.join(tmp, 'skill');
  fs.mkdirSync(dir);
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function writeSkillMd(text: string): void {
  fs.writeFileSync(path.join(dir, 'SKILL.md'), text);
}

/** 在技能目录下写一个文件（相对路径，可带子目录），返回绝对路径 */
function write(relative: string, content: string | Buffer): string {
  const full = path.join(dir, relative);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  return full;
}

describe('skill/content', () => {
  it('正常解析：frontmatter 字段、正文不含 frontmatter、文件清单跳过 .sha256 与点文件', () => {
    // 目录：SKILL.md（---\nname: A\ndescription: d\n---\n# 标题\n正文）、.sha256、.DS_Store、references/x.md
    const md = '---\nname: A\ndescription: d\n---\n# 标题\n正文\n';
    writeSkillMd(md);
    write('.sha256', 'deadbeef');
    write('.DS_Store', 'x');
    write(path.join('references', 'x.md'), '# 参考\n');
    const c = readSkillContent(dir);
    expect(c.frontmatter?.name).toBe('A');
    expect(c.body.trim()).toBe('# 标题\n正文');
    expect(c.files.map((f) => f.path)).toEqual(['references/x.md']);
    expect(c.dirExists).toBe(true);

    // 字段全集：frontmatter 只带 name / description 时其余落缺省；正文是闭栏之后的原文（不 trim）
    expect(c).toEqual({
      dir,
      dirExists: true,
      skillMd: md,
      body: '# 标题\n正文\n',
      frontmatter: { name: 'A', description: 'd', version: '1.0.0', allowedTools: [], tags: [] },
      files: [{ path: 'references/x.md', size: Buffer.byteLength('# 参考\n') }],
      truncated: false,
      filesTruncated: false,
    });
  });

  it('两个常量的值', () => {
    expect(SKILL_MD_MAX_BYTES).toBe(256 * 1024);
    expect(SKILL_FILES_MAX).toBe(300);
  });

  it('缺 frontmatter 不抛：frontmatter 为 null，body 等于全文', () => {
    const md = '# 只有正文\n\n没有 frontmatter。\n';
    writeSkillMd(md);
    const c = readSkillContent(dir);
    expect(c.frontmatter).toBeNull();
    expect(c.body).toBe(md);
    expect(c.skillMd).toBe(md);
  });

  it('frontmatter 字段齐时原样带出：version / allowedTools / tags', () => {
    writeSkillMd(
      '---\nname: A\ndescription: d\nversion: 2.3.4\nallowedTools:\n  - read_file\n  - write_file\ntags:\n  - code-review\n  - security\n---\n正文',
    );
    expect(readSkillContent(dir).frontmatter).toEqual({
      name: 'A',
      description: 'd',
      version: '2.3.4',
      allowedTools: ['read_file', 'write_file'],
      tags: ['code-review', 'security'],
    });
  });

  it('frontmatter 解析不出时一律 null 且 body = 全文：语法错误、非对象、缺字段、字段不是字符串或全是空白', () => {
    const cases: Array<[string, string]> = [
      ['YAML 语法错误（括号没闭合）', '---\nname: [没闭合\ndescription: d\n---\n正文'],
      ['YAML 语法错误（重复键）', '---\nname: A\nname: B\ndescription: d\n---\n正文'],
      ['标量不是对象', '---\njust text\n---\n正文'],
      ['数组不是对象', '---\n- a\n- b\n---\n正文'],
      ['空 frontmatter', '---\n---\n正文'],
      ['缺 name', '---\ndescription: d\n---\n正文'],
      ['缺 description', '---\nname: A\n---\n正文'],
      ['name 是数字', '---\nname: 42\ndescription: d\n---\n正文'],
      ['description 是数组', '---\nname: A\ndescription: [a, b]\n---\n正文'],
      ['name 全是空白', '---\nname: "   "\ndescription: d\n---\n正文'],
      ['description 是空串', '---\nname: A\ndescription: ""\n---\n正文'],
      ['闭栏后没有换行（与 loader 同款正则，匹配不上）', '---\nname: A\ndescription: d\n---'],
    ];
    for (const [label, md] of cases) {
      writeSkillMd(md);
      const c = readSkillContent(dir);
      expect(c.frontmatter, label).toBeNull();
      expect(c.body, label).toBe(md);
      expect(c.skillMd, label).toBe(md);
    }
  });

  it('frontmatter 其余字段类型不对时归一成合法值：version 非字符串 → 1.0.0；tags / allowedTools 不是数组 → []；数组里只留非空白字符串', () => {
    writeSkillMd(
      '---\nname: A\ndescription: d\nversion: 1.0\nallowedTools: Bash\ntags:\n  - 数据库\n  - 42\n  - ""\n  - "  "\n  - null\n---\n正文',
    );
    expect(readSkillContent(dir).frontmatter).toEqual({
      name: 'A',
      description: 'd',
      version: '1.0.0',
      allowedTools: [],
      tags: ['数据库'],
    });
    // version 是空白字符串同样落缺省
    writeSkillMd('---\nname: A\ndescription: d\nversion: "  "\n---\n正文');
    expect(readSkillContent(dir).frontmatter?.version).toBe('1.0.0');
  });

  it('CRLF 行尾照常分离 frontmatter，正文与全文都不残留 CR（与 loader 同款行尾归一）', () => {
    writeSkillMd('---\r\nname: A\r\ndescription: d\r\n---\r\n# 标题\r\n正文\r\n');
    const c = readSkillContent(dir);
    expect(c.frontmatter?.name).toBe('A');
    expect(c.skillMd).toBe('---\nname: A\ndescription: d\n---\n# 标题\n正文\n');
    expect(c.body).toBe('# 标题\n正文\n');
  });

  it('SKILL.md 超 256 KB 被截断并标 truncated；文件超 300 个标 filesTruncated；不跟随符号链接', () => {
    writeSkillMd('x'.repeat(SKILL_MD_MAX_BYTES + 1));
    // 两个链接的名字排在 300 条的截断点之前——被跟随的话一定进得了清单
    const secret = path.join(tmp, 'secret.md');
    fs.writeFileSync(secret, 'secret');
    fs.symlinkSync(secret, path.join(dir, '0-link.md'));
    fs.mkdirSync(path.join(tmp, 'outside-dir'));
    fs.writeFileSync(path.join(tmp, 'outside-dir', 'leak.md'), 'leak');
    fs.symlinkSync(path.join(tmp, 'outside-dir'), path.join(dir, '0-linkdir'), 'dir');
    for (let i = 0; i < SKILL_FILES_MAX + 1; i += 1) {
      write(`f-${String(i).padStart(4, '0')}.md`, 'x');
    }

    const c = readSkillContent(dir);
    expect(c.truncated).toBe(true);
    expect(c.skillMd).toBe('x'.repeat(SKILL_MD_MAX_BYTES));
    expect(c.filesTruncated).toBe(true);
    expect(c.files).toHaveLength(SKILL_FILES_MAX);
    const paths = c.files.map((f) => f.path);
    expect(paths).not.toContain('0-link.md');
    expect(paths.some((p) => p.startsWith('0-linkdir/'))).toBe(false);
  });

  it('目录不存在：dirExists=false，不抛', () => {
    expect(readSkillContent(path.join(tmp, 'nope')).dirExists).toBe(false);
    expect(readSkillContent(path.join(tmp, 'nope'))).toEqual({
      dir: path.join(tmp, 'nope'),
      dirExists: false,
      skillMd: '',
      body: '',
      frontmatter: null,
      files: [],
      truncated: false,
      filesTruncated: false,
    });
  });

  it('路径是普通文件而不是目录：dirExists=false', () => {
    const file = path.join(tmp, 'not-a-dir');
    fs.writeFileSync(file, 'x');
    expect(readSkillContent(file)).toMatchObject({
      dir: file,
      dirExists: false,
      skillMd: '',
      body: '',
      frontmatter: null,
      files: [],
    });
  });

  it('目录在但 SKILL.md 被删：dirExists=true，内容为空，附属文件照常列出', () => {
    write(path.join('references', 'x.md'), 'x');
    expect(readSkillContent(dir)).toEqual({
      dir,
      dirExists: true,
      skillMd: '',
      body: '',
      frontmatter: null,
      files: [{ path: 'references/x.md', size: 1 }],
      truncated: false,
      filesTruncated: false,
    });
  });

  it('SKILL.md 是个目录（读不了）：不抛，内容为空', () => {
    fs.mkdirSync(path.join(dir, 'SKILL.md'));
    expect(() => readSkillContent(dir)).not.toThrow();
    expect(readSkillContent(dir)).toMatchObject({
      dirExists: true,
      skillMd: '',
      body: '',
      frontmatter: null,
      files: [],
    });
  });

  it('SKILL.md 恰好 256 KB 不截断、全文原样；多 1 个字节即截断到上限', () => {
    const exact = 'x'.repeat(SKILL_MD_MAX_BYTES);
    writeSkillMd(exact);
    expect(readSkillContent(dir)).toMatchObject({ skillMd: exact, body: exact, truncated: false });
    writeSkillMd(`${exact}y`);
    expect(readSkillContent(dir)).toMatchObject({ skillMd: exact, body: exact, truncated: true });
  });

  it('截断不切在多字节字符中间：2 / 3 / 4 字节字符 × 边界后第 1–3 字节（2 字节字符只有前 2 组是边界切法，第 3 组为普通截断回归）', () => {
    for (const ch of ['é', '中', '😀']) {
      for (let inside = 1; inside <= 3; inside += 1) {
        // 上限边界落在这个字符的第 inside 个字节之后
        const content = `${'x'.repeat(SKILL_MD_MAX_BYTES - inside)}${ch}尾巴`;
        // 独立口径：从全文末尾一个码点一个码点地退（不能按 UTF-16 单元切，emoji 是两个单元），直到放得进上限
        const codePoints = [...content];
        let expected = content;
        while (Buffer.byteLength(expected, 'utf8') > SKILL_MD_MAX_BYTES) {
          codePoints.pop();
          expected = codePoints.join('');
        }
        writeSkillMd(content);
        const c = readSkillContent(dir);
        const label = `${JSON.stringify(ch)}（${Buffer.byteLength(ch)} 字节），边界在其第 ${inside} 字节后`;
        expect(c.truncated, label).toBe(true);
        expect(c.skillMd, label).toBe(expected);
        expect(c.skillMd.endsWith('\uFFFD'), label).toBe(false);
      }
    }
  });

  it('截断落在 frontmatter 里面：frontmatter 为 null，body 是截断后的全文', () => {
    writeSkillMd(`---\nname: A\ndescription: ${'d'.repeat(SKILL_MD_MAX_BYTES)}\n---\n正文`);
    const c = readSkillContent(dir);
    expect(c.truncated).toBe(true);
    expect(c.frontmatter).toBeNull();
    expect(c.skillMd.startsWith('---\nname: A\ndescription: dddd')).toBe(true);
    expect(c.skillMd).toHaveLength(SKILL_MD_MAX_BYTES);
    expect(c.body).toBe(c.skillMd);
  });

  it('截断发生在正文里：frontmatter 照常解析，body 是截断后全文里分出来的正文', () => {
    const head = '---\nname: A\ndescription: d\n---\n';
    writeSkillMd(`${head}${'x'.repeat(SKILL_MD_MAX_BYTES)}`);
    const c = readSkillContent(dir);
    expect(c.truncated).toBe(true);
    expect(c.frontmatter?.name).toBe('A');
    expect(c.body).toBe(c.skillMd.slice(head.length));
    expect(c.body.startsWith('xxx')).toBe(true);
  });

  it('CRLF 的 SKILL.md 截断后同样归一成 LF', () => {
    writeSkillMd('# 标题\r\n\r\n正文\r\n'.repeat(20_000));
    const c = readSkillContent(dir);
    expect(c.truncated).toBe(true);
    expect(c.skillMd).not.toContain('\r');
    expect(Buffer.byteLength(c.skillMd, 'utf8')).toBeLessThanOrEqual(SKILL_MD_MAX_BYTES);
  });

  it('文件清单：递归、按相对路径排序（码点序、POSIX 分隔符）、size 是字节数；嵌套目录里的安装标记与点文件同样跳过；根目录的 SKILL.md 不进清单、子目录里的 SKILL.md 算附属文件', () => {
    writeSkillMd('正文');
    write('references/SKILL.md', '子技能');
    write('references/common.md', 'a');
    write('scripts/run.sh', 'echo\n');
    write('scripts.md', 'x');
    write('Zebra.md', 'zz');
    write(path.join('scripts', 'nested', '.installed'), 'x');
    write(path.join('scripts', 'nested', '.sha256'), 'x');
    write(path.join('.git', 'config'), 'x');
    write(path.join('assets', '.DS_Store'), 'x');
    write('assets/logo.png', Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    const c = readSkillContent(dir);
    expect(c.files).toEqual([
      { path: 'Zebra.md', size: 2 },
      { path: 'assets/logo.png', size: 4 },
      { path: 'references/SKILL.md', size: 9 },
      { path: 'references/common.md', size: 1 },
      // 「scripts.md」排在「scripts/」里的文件前面：'.'（0x2E）< '/'（0x2F）
      { path: 'scripts.md', size: 1 },
      { path: 'scripts/run.sh', size: 5 },
    ]);
    expect(c.filesTruncated).toBe(false);
  });

  it('不跟随符号链接：指向目录外 / 目录内的链接文件与链接目录都不列，悬空链接也不抛', () => {
    writeSkillMd('正文');
    const outsideDir = path.join(tmp, 'outside');
    fs.mkdirSync(outsideDir);
    fs.writeFileSync(path.join(outsideDir, 'secret.md'), '12345');
    fs.symlinkSync(path.join(outsideDir, 'secret.md'), path.join(dir, 'a-out-file.md'));
    fs.symlinkSync(outsideDir, path.join(dir, 'b-out-dir'), 'dir');
    fs.mkdirSync(path.join(dir, 'realdir'));
    fs.writeFileSync(path.join(dir, 'realdir', 'in.md'), 'x');
    fs.symlinkSync(path.join(dir, 'real.md'), path.join(dir, 'c-in-file.md'));
    fs.symlinkSync(path.join(dir, 'realdir'), path.join(dir, 'd-in-dir'), 'dir');
    fs.symlinkSync(path.join(tmp, 'nowhere'), path.join(dir, 'e-dangling.md'));
    write('real.md', 'r');

    expect(readSkillContent(dir).files).toEqual([
      { path: 'real.md', size: 1 },
      { path: 'realdir/in.md', size: 1 },
    ]);
  });

  it('恰好 300 条不截断——空目录、被跳过的条目与符号链接都不计数', () => {
    for (let i = 0; i < SKILL_FILES_MAX; i += 1) {
      write(`f-${String(i).padStart(4, '0')}.md`, 'x');
    }
    fs.mkdirSync(path.join(dir, 'empty-dir'));
    write('.installed', 'x');
    fs.symlinkSync(path.join(tmp, 'nowhere'), path.join(dir, '0-dangling.md'));

    const c = readSkillContent(dir);
    expect(c.files).toHaveLength(SKILL_FILES_MAX);
    expect(c.filesTruncated).toBe(false);
  });

  it('超过 300 条时停在 300，留下的是相对路径序最前的 300 条', () => {
    for (let i = 0; i < SKILL_FILES_MAX + 5; i += 1) {
      write(`scripts/f-${String(i).padStart(3, '0')}.md`, 'x');
    }
    write('scripts.md', 'x');
    write('zzz.md', 'x');

    const c = readSkillContent(dir);
    expect(c.filesTruncated).toBe(true);
    const paths = c.files.map((f) => f.path);
    expect(paths).toHaveLength(SKILL_FILES_MAX);
    // 「scripts.md」排在「scripts/」里的文件前面，所以它在、排在最后的 zzz.md 不在
    expect(paths[0]).toBe('scripts.md');
    expect(paths[1]).toBe('scripts/f-000.md');
    expect(paths[SKILL_FILES_MAX - 1]).toBe('scripts/f-298.md');
    expect(paths).not.toContain('zzz.md');
    // 独立口径：整份清单按路径升序
    expect(paths).toEqual([...paths].sort());
  });
});
