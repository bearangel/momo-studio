// electron/tests/agent/turn-context.test.ts
// turn-context：ExpandedContext → 本轮用户正文包装（<user-context> 块）。
// 错误路径铁律：content=null 的文件渲染为「按需读取」提示行，不是吞掉。
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { renderTurnBody, renderUserContext } from '../../src/main/agent/turn-context';
import type {
  ExpandedContext,
  ExpandedFolderItem,
  ExpandedSessionItem,
  ExpandedSkillItem,
} from '../../src/main/agent/runtime-config';

const ctx: ExpandedContext = {
  skills: [{ slug: 'code-review', name: '代码审查', body: '逐条审查变更' }],
  files: [
    { path: 'src/a.ts', content: 'const a = 1;' },
    { path: 'big.bin', content: null },
  ],
  images: [],
  droppedImages: [],
};

describe('renderUserContext', () => {
  it('渲染 skill 正文与文件内容块', () => {
    const s = renderUserContext(ctx);
    expect(s).toContain('<user-context>');
    expect(s).toContain('<skill name="代码审查">');
    expect(s).toContain('逐条审查变更');
    expect(s).toContain('<file path="src/a.ts">');
    expect(s).toContain('const a = 1;');
  });

  it('content=null 的文件渲染为按需读取提示', () => {
    const s = renderUserContext(ctx);
    expect(s).toContain('<file path="big.bin">');
    expect(s).toContain('文件过大，请用文件工具按需读取');
  });

  it('空上下文返回空串', () => {
    expect(renderUserContext({ skills: [], files: [], images: [], droppedImages: [] })).toBe('');
  });
});

describe('renderTurnBody', () => {
  it('无 context 原样返回', () => {
    expect(renderTurnBody('你好', undefined)).toBe('你好');
  });

  it('有 context 时块在前正文在后，空正文也成立', () => {
    expect(renderTurnBody('你好', ctx)).toContain('你好');
    expect(renderTurnBody('', ctx)).toContain('<user-context>');
    expect(renderTurnBody('', ctx).endsWith('\n\n')).toBe(false);
  });
});

// === 技能目录（@技能引用，spec 2026-12-22 §6.7）：技能项带 dir 时正文前拼技能目录头部 ===
// 头部与 loadSkill 同一个生成函数（buildSkillHeader：四行、不带文件清单）；没有 dir 的项
// （旧载荷 / 不可用占位项）逐字不变——<skill> 标签与 name 属性两种情形都不改。
describe('renderUserContext skill 块的技能目录（@技能引用带技能目录）', () => {
  let skillDir: string;

  beforeAll(() => {
    // 真实目录 + 附带文件：dir 被错传成带清单（withFileList: true）时清单会出现在输出里
    skillDir = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-turn-ctx-skill-'));
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: PPT 大师\n---\n逐页生成幻灯片。');
    fs.mkdirSync(path.join(skillDir, 'scripts'));
    fs.writeFileSync(path.join(skillDir, 'scripts', 'build.py'), 'print("ok")');
  });

  afterAll(() => {
    fs.rmSync(skillDir, { recursive: true, force: true });
  });

  /** 只有技能项的上下文（其余引用为空） */
  const onlySkills = (...skills: ExpandedSkillItem[]): ExpandedContext => ({
    skills,
    files: [],
    images: [],
    droppedImages: [],
  });

  it('有 dir 的技能项：<skill> 内正文前有 [技能目录] 行与两行指引、不含文件清单', () => {
    const out = renderUserContext(
      onlySkills({ slug: 'ppt-master', name: 'PPT 大师', body: '逐页生成幻灯片。', dir: skillDir }),
    );
    expect(out).toBe(
      '<user-context>\n' +
        '<skill name="PPT 大师">\n' +
        `[技能目录] ${skillDir}\n` +
        '技能自带的文件都在这个目录下；SKILL.md 里的相对路径（scripts/…、references/…、templates/…）都相对它。\n' +
        // 指引里的技能标识取 s.slug（不是展示名 s.name）
        '- 读文本文件：readResource(skill="ppt-master", path="references/xxx.md")；path 是目录时返回该目录的清单。\n' +
        `- 运行脚本、复制模板或其它二进制文件：用 bash 写绝对路径，如 python3 "${skillDir}/scripts/xxx.py"。当前目录是工作空间；不要往技能目录里写，产物写到工作空间。\n` +
        '\n' +
        '逐页生成幻灯片。\n' +
        '</skill>\n' +
        '</user-context>',
    );
    // 目录里有 scripts/build.py——@技能 的头部不带文件清单
    expect(out).not.toContain('附带文件');
    expect(out).not.toContain('build.py');
  });

  it('无 dir 的技能项逐字不变（既有断言不动即绿）', () => {
    // 旧载荷：没有 dir 键
    expect(
      renderUserContext(onlySkills({ slug: 'code-review', name: '代码审查', body: '逐条审查变更' })),
    ).toBe('<user-context>\n<skill name="代码审查">\n逐条审查变更\n</skill>\n</user-context>');
    // 不可用占位项（context-expander 不给它 dir）
    expect(
      renderUserContext(onlySkills({ slug: 'gone', name: '已删除', body: '[skill 已不可用]' })),
    ).toBe('<user-context>\n<skill name="已删除">\n[skill 已不可用]\n</skill>\n</user-context>');
  });

  it('dir 算作没有：键在但值为 undefined / 空串 / null / 非字符串（线协议漂移）→ 逐字不变、不拼头部', () => {
    const verbatim = '<user-context>\n<skill name="代码审查">\n逐条审查变更\n</skill>\n</user-context>';
    for (const dir of [undefined, '', null, 42, {}]) {
      expect(
        renderUserContext(
          onlySkills({
            slug: 'code-review',
            name: '代码审查',
            body: '逐条审查变更',
            dir,
          } as unknown as ExpandedSkillItem),
        ),
        `dir=${String(dir)}`,
      ).toBe(verbatim);
    }
  });

  it('同一个上下文里有 dir 与无 dir 的技能项各按各的渲染，先后顺序不变', () => {
    const out = renderUserContext(
      onlySkills(
        { slug: 'ppt-master', name: 'PPT 大师', body: '逐页生成幻灯片。', dir: skillDir },
        { slug: 'code-review', name: '代码审查', body: '逐条审查变更' },
        { slug: 'gone', name: '已删除', body: '[skill 已不可用]' },
      ),
    );
    expect(out.indexOf('<skill name="PPT 大师">')).toBeLessThan(out.indexOf('<skill name="代码审查">'));
    expect(out.indexOf('<skill name="代码审查">')).toBeLessThan(out.indexOf('<skill name="已删除">'));
    expect(out).toContain(
      '逐页生成幻灯片。\n</skill>\n' +
        '<skill name="代码审查">\n逐条审查变更\n</skill>\n' +
        '<skill name="已删除">\n[skill 已不可用]\n</skill>',
    );
    // 头部只出现在带 dir 的那一项里
    expect(out.match(/\[技能目录\]/g) ?? []).toHaveLength(1);
  });
});

describe('renderUserContext sessions 块（跨会话引用）', () => {
  const sess = (over: Partial<ExpandedSessionItem> = {}): ExpandedSessionItem => ({
    sessionId: 's1',
    title: '设计讨论',
    kind: 'chat',
    memberNames: ['用户', 'Coder'],
    messageCount: 12,
    lastMessageAt: 1_700_000_000_000,
    missing: false,
    ...over,
  });

  it('正常态：元信息 + read_session 提示（含 sessionId）', () => {
    const out = renderUserContext({
      skills: [],
      files: [],
      images: [],
      droppedImages: [],
      sessions: [sess()],
    });
    expect(out).toContain('<session id="s1" title="设计讨论">');
    expect(out).toContain('成员=用户/Coder');
    expect(out).toContain('消息数=12');
    expect(out).toContain('read_session');
    expect(out).toContain('sessionId="s1"');
  });

  it('missing 态：降级文案，不出现 read_session 提示', () => {
    const out = renderUserContext({
      skills: [],
      files: [],
      images: [],
      droppedImages: [],
      sessions: [sess({ missing: true })],
    });
    expect(out).toContain('该会话已删除或不可访问');
    expect(out).not.toContain('read_session');
  });

  it('sessions 缺省（旧载荷）→ 无 session 块，skills/files 照常', () => {
    const out = renderUserContext({
      skills: [],
      files: [{ path: 'a.ts', content: 'x' }],
      images: [],
      droppedImages: [],
    });
    expect(out).not.toContain('<session');
    expect(out).toContain('<file path="a.ts">');
  });
});

describe('renderUserContext folders 块（文件夹引用）', () => {
  const folder = (over: Partial<ExpandedFolderItem> = {}): ExpandedFolderItem => ({
    path: 'backend/erp-order',
    entries: ['src/', 'pom.xml', 'src/main/java/OrderController.java'],
    totalFiles: 2,
    totalDirs: 1,
    truncated: false,
    missing: false,
    ...over,
  });

  it('正常目录：渲染 <folder path files dirs>、工具聚焦指引与目录结构清单', () => {
    const out = renderUserContext({
      skills: [],
      files: [],
      folders: [
        folder({
          entries: ['pom.xml', 'src/', 'src/main/java/OrderController.java'],
          totalFiles: 2,
          totalDirs: 1,
        }),
      ],
      images: [],
      droppedImages: [],
    });

    expect(out).toBe(
      '<user-context>\n' +
        '<folder path="backend/erp-order" files="2" dirs="1">\n' +
        '用户引用此文件夹作为分析范围。请使用 list_dir / glob / grep / read_file 工具聚焦该目录按需读取分析。\n' +
        '目录结构清单（已排除 .gitignore 与构建产物，共展示 3/3 项）：\n' +
        '- pom.xml\n' +
        '- src/\n' +
        '- src/main/java/OrderController.java\n' +
        '</folder>\n' +
        '</user-context>',
    );
  });

  it('截断目录：附注仅展示前 N 项及 list_dir / glob 提示', () => {
    const entries = Array.from({ length: 200 }, (_, i) => `file-${i + 1}.ts`);
    const out = renderUserContext({
      skills: [],
      files: [],
      folders: [
        folder({
          path: 'large-module',
          entries,
          totalFiles: 240,
          totalDirs: 10,
          truncated: true,
        }),
      ],
      images: [],
      droppedImages: [],
    });

    expect(out).toContain('<folder path="large-module" files="240" dirs="10">');
    expect(out).toContain('目录结构清单（已排除 .gitignore 与构建产物，共展示 200/250 项）：');
    expect(out).toContain('- file-1.ts');
    expect(out).toContain('- file-200.ts');
    expect(out).toContain('（仅展示前 200 项，更多文件请在该目录下调用 list_dir / glob 查看）');
  });

  it('空目录：渲染空目录（或全部被忽略）提示，不出现清单行', () => {
    const out = renderUserContext({
      skills: [],
      files: [],
      folders: [
        folder({
          path: 'empty-dir',
          entries: [],
          totalFiles: 0,
          totalDirs: 0,
          truncated: false,
        }),
      ],
      images: [],
      droppedImages: [],
    });

    expect(out).toContain('<folder path="empty-dir" files="0" dirs="0">');
    expect(out).toContain('用户引用此文件夹作为分析范围。请使用 list_dir / glob / grep / read_file 工具聚焦该目录按需读取分析。');
    expect(out).toContain('该文件夹当前为空（或全部内容已被 .gitignore 忽略）');
    expect(out).not.toContain('目录结构清单');
  });

  it('missing=true：渲染不可访问提示且不带 files/dirs 属性与工具指引', () => {
    const out = renderUserContext({
      skills: [],
      files: [],
      folders: [
        folder({
          path: 'backend/erp-order',
          entries: [],
          totalFiles: 0,
          totalDirs: 0,
          truncated: false,
          missing: true,
        }),
      ],
      images: [],
      droppedImages: [],
    });

    expect(out).toBe(
      '<user-context>\n' +
        '<folder path="backend/erp-order">\n' +
        '该文件夹不存在或不可访问。\n' +
        '</folder>\n' +
        '</user-context>',
    );
  });

  it('XML 属性转义：path 含引号、&、< 时正确转义', () => {
    const out = renderUserContext({
      skills: [],
      files: [],
      folders: [
        folder({
          path: 'docs/a&b "c" <d>',
          entries: ['readme.md'],
          totalFiles: 1,
          totalDirs: 0,
        }),
        folder({
          path: 'bad/"<x>&y',
          entries: [],
          totalFiles: 0,
          totalDirs: 0,
          missing: true,
        }),
      ],
      images: [],
      droppedImages: [],
    });

    expect(out).toContain('<folder path="docs/a&amp;b &quot;c&quot; &lt;d>" files="1" dirs="0">');
    expect(out).toContain('<folder path="bad/&quot;&lt;x>&amp;y">');
  });

  it('folders 缺省或为空且其余皆空 → 不渲染 folder 块；仅 folders + 空正文经 renderTurnBody 正确包装', () => {
    expect(
      renderUserContext({ skills: [], files: [], folders: [], images: [], droppedImages: [] }),
    ).toBe('');

    const onlyFolder: ExpandedContext = {
      skills: [],
      files: [],
      folders: [folder()],
      images: [],
      droppedImages: [],
    };
    const body = renderTurnBody('', onlyFolder);
    expect(body).toContain('<folder path="backend/erp-order"');
    expect(body.endsWith('\n\n')).toBe(false);
  });
});
