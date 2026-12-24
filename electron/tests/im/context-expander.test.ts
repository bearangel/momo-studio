// electron/tests/im/context-expander.test.ts
// context-expander：skill 展开（成功/不可用占位）+ 文件读取（内联/超大/总量/逃逸/不存在）。
// momo-test-rules：文件系统用真实临时目录（不 mock fs）；skill 用真实 SKILL.md 文件；
// 错误路径与空输入专项用例全覆盖（总量累计超限 / workspaceId=null / 空 context）。
import { describe, it, expect, vi, beforeAll, afterAll, afterEach, beforeEach, type MockInstance } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  expandMessageContext,
  expandSkillsForHistory,
  FOLDER_FALLBACK_TIME_BUDGET_MS,
  FOLDER_FALLBACK_VISIT_CAP,
  MAX_CONTEXT_FOLDERS,
  MAX_FOLDER_MANIFEST_ENTRIES,
  MAX_IMAGE_BASE64_CHARS,
  MAX_INLINE_FILE_BYTES,
  MAX_TOTAL_INLINE_BYTES,
  setExpanderDeps,
} from '../../src/main/im/context-expander';
import { renderUserContext } from '../../src/main/agent/turn-context';
import type { ExpandedContext } from '../../src/main/agent/runtime-config';
import { logger } from '../../src/main/logger';
import { __closeFileIoForTest, getFileIoService } from '../../src/main/files/file-io/index';
import { resolveFileIoSettings } from '../../src/main/files/file-io/file-io-settings';
import type { ContentIo } from '../../src/main/files/file-io/types';
import { setDefaultContentIo } from '../../src/main/files/workspace-fs';
import type { MessageContext } from '../../../renderer/src/ipc/types';
import { closeDb, getDb, runMigrations } from '../../src/main/storage/db';

let tmpRoot: string;
let wsId: string | null;
/** 图片素材字节（多模态 Task 5：断言 base64 与 mime 的已知输入） */
let pngBytes: Buffer;

beforeAll(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-ctx-'));
  // 伪 workspace 目录结构：expander 经测试注入的根解析函数取 workspace 目录
  fs.mkdirSync(path.join(tmpRoot, 'ws1'), { recursive: true });
  fs.writeFileSync(path.join(tmpRoot, 'ws1', 'a.ts'), 'export const a = 1;');
  // I4：合法 dotfile 素材（.env / .github 嵌套路径是正常 workspace 内容）
  fs.writeFileSync(path.join(tmpRoot, 'ws1', '.env'), 'SECRET=1');
  fs.mkdirSync(path.join(tmpRoot, 'ws1', '.github', 'workflows'), { recursive: true });
  fs.writeFileSync(path.join(tmpRoot, 'ws1', '.github', 'workflows', 'ci.yml'), 'jobs: {}');
  // 超大文件（> 64KB）
  fs.writeFileSync(path.join(tmpRoot, 'ws1', 'big.txt'), 'x'.repeat(MAX_INLINE_FILE_BYTES + 1));
  // 总量超限素材：5 个 60KB 文件（单个 ≤64KB 不触单文件上限；4 个累计 240KB ≤ 256KB，
  // 第 5 个 240+60=300KB > 256KB 触累计上限降级）
  const chunk = 'y'.repeat(60 * 1024);
  for (let i = 1; i <= 5; i++) {
    fs.writeFileSync(path.join(tmpRoot, 'ws1', `part${i}.txt`), chunk);
  }
  // 符号链接逃逸素材：ws1 内 symlink 指向 workspace 外的真实文件
  fs.writeFileSync(path.join(tmpRoot, 'outside.txt'), 'secret');
  fs.symlinkSync(path.join(tmpRoot, 'outside.txt'), path.join(tmpRoot, 'ws1', 'link.txt'));
  // skill 目录（custom 形态）
  fs.mkdirSync(path.join(tmpRoot, 'skills', 'demo'), { recursive: true });
  fs.writeFileSync(
    path.join(tmpRoot, 'skills', 'demo', 'SKILL.md'),
    '---\nname: 演示技能\ndescription: 测试用\nversion: 1.0.0\n---\n\n技能正文。',
  );
  // 图片素材（多模态 Task 5）：.momo/assets 内容寻址形态 + 各失败形态素材。
  // 字节不必是真实图片——expander 只按扩展名映射 mime、按字节算 base64
  const assetsDir = path.join(tmpRoot, 'ws1', '.momo', 'assets');
  fs.mkdirSync(assetsDir, { recursive: true });
  pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
  fs.writeFileSync(path.join(assetsDir, 'ab.png'), pngBytes);
  fs.writeFileSync(path.join(assetsDir, 'cd.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 4, 5]));
  fs.writeFileSync(path.join(assetsDir, 'ef.bmp'), Buffer.from([0x42, 0x4d, 6, 7]));
  // base64 超限素材：raw 8MB+ → base64 文本 ≈11MB > 8MB 上限
  fs.writeFileSync(path.join(assetsDir, 'huge.png'), Buffer.alloc(8 * 1024 * 1024 + 1024, 7));
  // 未知扩展名素材（.txt 不在图片 mime 白名单）
  fs.writeFileSync(path.join(assetsDir, 'note.txt'), 'not an image');
  // 注入测试依赖（生产路径依赖 electron app / SQLite，不进测试）：
  // skillRoots 注入即完全接管 skill 解析；workspaceDir 注入即绕开 getWorkspace DB 查询
  setExpanderDeps({
    skillRoots: [path.join(tmpRoot, 'skills')],
    workspaceDir: () => path.join(tmpRoot, 'ws1'),
  });
  wsId = 'ws1';
});

afterAll(() => {
  setExpanderDeps({});
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('expandMessageContext', () => {
  it('skill 展开正文与名称', async () => {
    const r = await expandMessageContext(wsId, { skills: [{ slug: 'demo', name: '演示技能' }], files: [] });
    expect(r.skills).toHaveLength(1);
    expect(r.skills[0]!.body).toContain('技能正文。');
    expect(r.skills[0]!.name).toBe('演示技能');
  });

  it('skill 不可用降级为占位（不抛错）', async () => {
    const r = await expandMessageContext(wsId, { skills: [{ slug: 'gone', name: '已删除' }], files: [] });
    expect(r.skills[0]!.body).toBe('[skill 已不可用]');
  });

  it('文件内联读取（≤64KB）', async () => {
    const r = await expandMessageContext(wsId, { skills: [], files: [{ path: 'a.ts' }] });
    expect(r.files[0]!.content).toBe('export const a = 1;');
  });

  it('超大文件 content=null 降级', async () => {
    const r = await expandMessageContext(wsId, { skills: [], files: [{ path: 'big.txt' }] });
    expect(r.files[0]!.content).toBeNull();
  });

  it('路径逃逸（.. 与绝对路径）按读取失败降级，不越 workspace', async () => {
    const r = await expandMessageContext(wsId, {
      skills: [],
      files: [{ path: '../outside.txt' }, { path: '/etc/passwd' }],
    });
    expect(r.files[0]!.content).toBeNull();
    expect(r.files[1]!.content).toBeNull();
  });

  it('不存在文件 content=null 降级', async () => {
    const r = await expandMessageContext(wsId, { skills: [], files: [{ path: 'nope.ts' }] });
    expect(r.files[0]!.content).toBeNull();
  });

  it('总量累计超限：超出 MAX_TOTAL 后其余文件降级（单文件均不超限）', async () => {
    const r = await expandMessageContext(wsId, {
      skills: [],
      files: [1, 2, 3, 4, 5].map((i) => ({ path: `part${i}.txt` })),
    });
    // 前 4 个累计 240KB ≤ 256KB：内联
    expect(r.files[0]!.content).not.toBeNull();
    expect(r.files[3]!.content).not.toBeNull();
    expect(r.files[3]!.content).toHaveLength(60 * 1024);
    // 第 5 个累计将达 300KB > 256KB：降级
    expect(r.files[4]!.content).toBeNull();
    expect(MAX_TOTAL_INLINE_BYTES).toBe(256 * 1024);
  });

  it('workspaceId=null 时文件全部降级（无根可依附）', async () => {
    const r = await expandMessageContext(null, { skills: [], files: [{ path: 'a.ts' }] });
    expect(r.files[0]!.content).toBeNull();
  });

  it('符号链接逃逸（指向 workspace 外）降级 content=null', async () => {
    const r = await expandMessageContext(wsId, { skills: [], files: [{ path: 'link.txt' }] });
    expect(r.files[0]!.content).toBeNull();
  });

  it('恶意 slug（路径穿越形态）按不可用降级占位', async () => {
    const r = await expandMessageContext(wsId, {
      skills: [{ slug: '../../etc', name: 'evil' }],
      files: [],
    });
    expect(r.skills[0]!.body).toBe('[skill 已不可用]');
  });

  it('空 context 返回空结构（folders/images/droppedImages/sessions 恒为数组）', async () => {
    const r = await expandMessageContext(wsId, { skills: [], files: [] });
    expect(r).toEqual({
      skills: [],
      files: [],
      folders: [],
      images: [],
      droppedImages: [],
      sessions: [],
    });
  });

  // === I4 回归锁（终审修复）：合法 dotfile 不再一刀切拒绝 ===
  // 缺陷：isSafeRelativePath 的 !norm.startsWith('.') 拒绝一切 dotfile——
  // .env / .github/... 全静默降级 content=null 且提示误导「文件过大」。
  // 修复语义：仅拒「. / .. / 父逃逸前缀」；dotfile 是正常 workspace 内容。

  it('I4：.env dotfile 正常内联（不再被 startsWith(.) 误拒）', async () => {
    const r = await expandMessageContext(wsId, { skills: [], files: [{ path: '.env' }] });
    expect(r.files[0]!.content).toBe('SECRET=1');
  });

  it('I4：.github/workflows/ci.yml 嵌套 dotfile 路径正常内联', async () => {
    const r = await expandMessageContext(wsId, {
      skills: [],
      files: [{ path: '.github/workflows/ci.yml' }],
    });
    expect(r.files[0]!.content).toBe('jobs: {}');
  });

  it('I4：`.` / `./` 归一后是当前目录 → 仍拒（content=null）', async () => {
    const r = await expandMessageContext(wsId, { skills: [], files: [{ path: '.' }, { path: './' }] });
    expect(r.files[0]!.content).toBeNull();
    expect(r.files[1]!.content).toBeNull();
  });

  it('I4：`..` / 父逃逸前缀 / 绝对路径 → 仍拒（安全边界不变）', async () => {
    const r = await expandMessageContext(wsId, {
      skills: [],
      files: [{ path: '..' }, { path: '../x' }, { path: 'a/../../x' }, { path: '/etc/passwd' }],
    });
    expect(r.files.map((f) => f.content)).toEqual([null, null, null, null]);
  });

  it('注入的 workspaceDir 抛错时不抛错，文件 content=null 降级（永不抛错契约守卫）', async () => {
    // 模拟 getWorkspace 后端 DB 不可用：注入抛错的 workspaceDir 模拟同款异常。
    // 锁「expander 永不抛错」契约——下游必须自然降级而不是把异常向上冒泡。
    setExpanderDeps({
      skillRoots: [path.join(tmpRoot, 'skills')],
      workspaceDir: () => {
        throw new Error('db down');
      },
    });
    try {
      const r = await expandMessageContext(wsId, {
        skills: [],
        files: [{ path: 'a.ts' }, { path: 'big.txt' }],
      });
      // 抛错 → wsFs=null → 所有文件降级 content=null（不阻塞，不抛错）
      expect(r.files).toHaveLength(2);
      expect(r.files[0]!.content).toBeNull();
      expect(r.files[1]!.content).toBeNull();
    } finally {
      // 恢复 beforeAll 的注入，避免污染后续用例
      setExpanderDeps({
        skillRoots: [path.join(tmpRoot, 'skills')],
        workspaceDir: () => path.join(tmpRoot, 'ws1'),
      });
    }
  });

  // === I5 回归锁（终审修复）：元素级畸形输入不击穿「永不抛错」===
  // 缺陷：skills 元素 slug/name 非字符串时 isValidSkillSlug 的 slug.includes /
  // files 元素 path 非字符串时 path.isAbsolute 直接 TypeError——异常沿
  // routeUserChat 顶层 catch 被吃掉，消息落库不派发且无反馈。
  // IPC 入口（sanitizeMessageContext）剔除畸形元素，此处是绕过入口路径
  // （resume 重放 / 历史行）的第二层防御：typeof 守卫逐元素跳过。

  it('I5：畸形元素（skills:[123] / files:[456]）不抛错、合法元素照常展开', async () => {
    const malformed = {
      skills: [123, null, { slug: 'demo' }, { slug: 'demo', name: '演示技能' }],
      files: [456, null, {}, { path: 'a.ts' }],
    } as unknown as MessageContext;
    const r = await expandMessageContext(wsId, malformed);
    // 合法 skill（slug+name 均 string）照常展开；其余（数字 / null / 缺 name）剔除
    expect(r.skills).toHaveLength(1);
    expect(r.skills[0]!.body).toContain('技能正文。');
    // 合法文件照常内联；畸形（数字 / null / 缺 path）剔除
    expect(r.files).toHaveLength(1);
    expect(r.files[0]).toEqual({ path: 'a.ts', content: 'export const a = 1;' });
  });

  it('I5：全部元素畸形 → 空结果（不抛错、不产半截条目）', async () => {
    const malformed = {
      skills: [{ slug: 789, name: 'x' }],
      files: [{ path: ['evil'] }],
    } as unknown as MessageContext;
    const r = await expandMessageContext(wsId, malformed);
    expect(r).toEqual({
      skills: [],
      files: [],
      folders: [],
      images: [],
      droppedImages: [],
      sessions: [],
    });
  });

  // === 多模态 Task 5：images 展开（读文件→base64；一切失败剔除进 droppedImages） ===
  // 契约：expander 永不抛错；失败占位 [图片加载失败: path] 由 runtime（Task 8）
  // 从 droppedImages 渲染，本层只负责剔除 + 返回清单。

  it('合法图片读取为 base64（png/jpg/bmp mime 映射），droppedImages 空', async () => {
    const r = await expandMessageContext(wsId, {
      skills: [],
      files: [],
      images: [
        { path: '.momo/assets/ab.png', w: 100, h: 50 },
        { path: '.momo/assets/cd.jpg', w: 80, h: 60 },
        { path: '.momo/assets/ef.bmp', w: 10, h: 12 },
      ],
    });
    expect(r.images).toEqual([
      {
        path: '.momo/assets/ab.png',
        mime: 'image/png',
        base64: pngBytes.toString('base64'),
        w: 100,
        h: 50,
      },
      { path: '.momo/assets/cd.jpg', mime: 'image/jpeg', base64: expect.any(String), w: 80, h: 60 },
      { path: '.momo/assets/ef.bmp', mime: 'image/bmp', base64: expect.any(String), w: 10, h: 12 },
    ]);
    expect(r.droppedImages).toEqual([]);
  });

  it('文件缺失 → droppedImages 记录 path，不抛错', async () => {
    const r = await expandMessageContext(wsId, {
      skills: [],
      files: [],
      images: [{ path: '.momo/assets/gone.png', w: 1, h: 1 }],
    });
    expect(r.images).toEqual([]);
    expect(r.droppedImages).toEqual(['.momo/assets/gone.png']);
  });

  it('单图 base64 超 8MB 上限 → 剔除（raw 8MB → base64 ≈11MB）', async () => {
    const r = await expandMessageContext(wsId, {
      skills: [],
      files: [],
      images: [{ path: '.momo/assets/huge.png', w: 1, h: 1 }],
    });
    expect(r.images).toEqual([]);
    expect(r.droppedImages).toEqual(['.momo/assets/huge.png']);
    expect(MAX_IMAGE_BASE64_CHARS).toBe(8 * 1024 * 1024);
  });

  it('路径逃逸（../ 与绝对路径）→ 剔除不越 workspace', async () => {
    const r = await expandMessageContext(wsId, {
      skills: [],
      files: [],
      images: [{ path: '../escape.png', w: 1, h: 1 }, { path: '/etc/hosts.png', w: 1, h: 1 }],
    });
    expect(r.images).toEqual([]);
    expect(r.droppedImages).toEqual(['../escape.png', '/etc/hosts.png']);
  });

  it('未知扩展名（.txt）→ 剔除', async () => {
    const r = await expandMessageContext(wsId, {
      skills: [],
      files: [],
      images: [{ path: '.momo/assets/note.txt', w: 1, h: 1 }],
    });
    expect(r.images).toEqual([]);
    expect(r.droppedImages).toEqual(['.momo/assets/note.txt']);
  });

  it('旧消息无 images 字段 → images/droppedImages 空数组（兼容锁）', async () => {
    const r = await expandMessageContext(wsId, {
      skills: [{ slug: 'demo', name: '演示技能' }],
      files: [{ path: 'a.ts' }],
    });
    expect(r.images).toEqual([]);
    expect(r.droppedImages).toEqual([]);
    // skills/files 流不受 images 缺省影响
    expect(r.skills[0]!.body).toContain('技能正文。');
    expect(r.files[0]!.content).toBe('export const a = 1;');
  });

  it('workspaceId=null 时图片全部降级 droppedImages（无根可依附）', async () => {
    const r = await expandMessageContext(null, {
      skills: [],
      files: [],
      images: [{ path: '.momo/assets/ab.png', w: 1, h: 1 }],
    });
    expect(r.images).toEqual([]);
    expect(r.droppedImages).toEqual(['.momo/assets/ab.png']);
  });

  it('畸形元素（数字/null/缺 path/w 非数字）跳过，合法元素照常展开（元素级兜底）', async () => {
    const r = await expandMessageContext(wsId, {
      skills: [],
      files: [],
      images: [
        123,
        null,
        { path: 1, w: 2, h: 3 },
        { w: 1, h: 1 },
        { path: '.momo/assets/ab.png', w: 5, h: 5 },
      ],
    } as unknown as MessageContext);
    expect(r.images).toEqual([
      {
        path: '.momo/assets/ab.png',
        mime: 'image/png',
        base64: pngBytes.toString('base64'),
        w: 5,
        h: 5,
      },
    ]);
    // 畸形元素不进 droppedImages（path 可能都不是字符串，无法构成占位）
    expect(r.droppedImages).toEqual([]);
  });
});

// === 技能目录（spec 2026-12-22 §6.7）：@技能 展开项带技能目录 dir，占位项不带 ===
// 契约：ExpandedSkillItem.dir 可选——定位到 SKILL.md 的项带「SKILL.md 所在目录」的绝对路径
// （locateSkillMd 已经拿到的文件路径取上一级，不重复定位）；不可用占位项不带（没有可给的目录）。
// 消费点 agent/turn-context.ts 的 renderUserContext 只在 dir 在场时于正文前拼技能目录头部。
describe('expandMessageContext skills 的 dir（@技能引用带技能目录）', () => {
  /** Windows 的权限位不按 POSIX 生效、root 不受权限位约束：这两种环境下造不出「无读权限的文件」 */
  const cannotMakeUnreadable =
    process.platform === 'win32' || (typeof process.getuid === 'function' && process.getuid() === 0);
  let rootA: string;
  let rootB: string;
  /** 降级分支的 warn：静音（测试输出不留杂音），同时用它断言失败留痕 */
  let warnSpy: MockInstance<typeof logger.warn>;
  /** 还原文件级 beforeAll 注入的 deps（不能置空——同文件其它 describe 依赖它） */
  const restoreDeps = () =>
    setExpanderDeps({
      skillRoots: [path.join(tmpRoot, 'skills')],
      workspaceDir: () => path.join(tmpRoot, 'ws1'),
    });

  beforeAll(() => {
    rootA = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-ctx-dir-a-'));
    rootB = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-ctx-dir-b-'));
    // rootA：带 frontmatter 与附带文件的技能（大技能包形态）
    fs.mkdirSync(path.join(rootA, 'deck', 'scripts'), { recursive: true });
    fs.writeFileSync(
      path.join(rootA, 'deck', 'SKILL.md'),
      '---\nname: 幻灯片\ndescription: 做幻灯片\n---\n\n先问清主题。',
    );
    fs.writeFileSync(path.join(rootA, 'deck', 'scripts', 'build.py'), 'print("ok")');
    // rootB：没有 frontmatter 的技能（name 回退 slug）——定位到后一个根时 dir 也跟着落在那个根下
    fs.mkdirSync(path.join(rootB, 'plain'), { recursive: true });
    fs.writeFileSync(path.join(rootB, 'plain', 'SKILL.md'), '直接写正文。');
    // rootB：SKILL.md 的位置上是个目录——定位得到（existsSync 为真）但读不了
    fs.mkdirSync(path.join(rootB, 'dirmd', 'SKILL.md'), { recursive: true });
  });

  afterAll(() => {
    fs.rmSync(rootA, { recursive: true, force: true });
    fs.rmSync(rootB, { recursive: true, force: true });
  });

  beforeEach(() => {
    warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    setExpanderDeps({ skillRoots: [rootA, rootB], workspaceDir: () => null });
  });

  afterEach(() => {
    warnSpy.mockRestore();
    restoreDeps();
  });

  it('skill 展开带 dir（定位到的技能目录绝对路径）；不可用占位项不带 dir', async () => {
    const r = await expandMessageContext('ws-dir', {
      skills: [
        { slug: 'deck', name: '幻灯片' },
        { slug: 'plain', name: '随便填的展示名' },
        { slug: 'gone', name: '已删除' },
        { slug: '../../etc', name: 'evil' },
      ],
      files: [],
    });
    // 定位到 rootA 的技能：dir = SKILL.md 所在目录的绝对路径
    expect(r.skills[0]).toEqual({
      slug: 'deck',
      name: '幻灯片',
      body: '先问清主题。',
      dir: path.join(rootA, 'deck'),
    });
    // 定位到后一个根：dir 跟着定位结果落在 rootB 下（不是恒取第一个根）
    expect(r.skills[1]).toEqual({
      slug: 'plain',
      name: 'plain',
      body: '直接写正文。',
      dir: path.join(rootB, 'plain'),
    });
    expect(path.isAbsolute(r.skills[0]!.dir ?? '')).toBe(true);
    expect(path.isAbsolute(r.skills[1]!.dir ?? '')).toBe(true);
    // 不可用占位项（找不到 / 恶意 slug）：没有 dir 键
    expect(r.skills[2]).toEqual({ slug: 'gone', name: '已删除', body: '[skill 已不可用]' });
    expect(r.skills[3]).toEqual({ slug: '../../etc', name: 'evil', body: '[skill 已不可用]' });
    expect(r.skills[2]).not.toHaveProperty('dir');
    expect(r.skills[3]).not.toHaveProperty('dir');
    // 失败留痕
    expect(warnSpy).toHaveBeenCalledWith('context-expander：skill 不可用，降级占位', { slug: 'gone' });
    expect(warnSpy).toHaveBeenCalledWith('context-expander：skill 不可用，降级占位', {
      slug: '../../etc',
    });
  });

  // 终审修复波 E9（台账 L219）：marketplace 来源的 dir 零覆盖——本组其余用例都经 skillRoots 注入，完全跳过
  // cache_path 分支（读码是对的，但没有锁）。这里不注入 skillRoots，走生产路径：custom 根 → builtin 根 →
  // skill_definitions.cache_path；库落在临时用户数据目录里（真实迁移链，不碰真实库）
  it('marketplace 来源（skill_definitions.cache_path）：dir = cache_path；记账行在而目录里没有 SKILL.md → 定位不到、降级占位、不带 dir', async () => {
    const prevUserData = process.env.AP_USER_DATA_DIR;
    const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-ctx-dir-mkt-'));
    process.env.AP_USER_DATA_DIR = userData;
    // 迁移链打近百行 info：只在这一段静音（不断言）
    const infoSpy = vi.spyOn(logger, 'info').mockImplementation(() => undefined);
    try {
      runMigrations();
    } finally {
      infoSpy.mockRestore();
    }
    try {
      const cacheDir = path.join(userData, 'cache', 'skills', 'mkt-skill', '1.2.3');
      fs.mkdirSync(cacheDir, { recursive: true });
      fs.writeFileSync(
        path.join(cacheDir, 'SKILL.md'),
        '---\nname: 市场技能\ndescription: 装在 cache_path 下\n---\n\n市场技能正文。',
      );
      // 记账行在、cache_path 指向的目录里却没有 SKILL.md（装到一半 / 被手工删了文件）
      const ghostDir = path.join(userData, 'cache', 'skills', 'ghost-skill', '1.0.0');
      fs.mkdirSync(ghostDir, { recursive: true });
      const insert = getDb().prepare(
        `INSERT INTO skill_definitions (id, name, slug, version, description, allowed_tools, cache_path, tags)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      insert.run('id-mkt', 'mkt-skill', 'mkt-skill', '1.2.3', '', '[]', cacheDir, '[]');
      insert.run('id-ghost', 'ghost-skill', 'ghost-skill', '1.0.0', '', '[]', ghostDir, '[]');
      // 不注入 skillRoots：定位走生产路径（custom 根 = <userData>/skills、builtin 根 = 仓库 resources/skills、
      // marketplace 表）——这两个 slug 在前两处都不存在，只能从表里找到
      setExpanderDeps({ workspaceDir: () => null });
      const r = await expandMessageContext('ws-dir', {
        skills: [
          { slug: 'mkt-skill', name: '随便填的展示名' },
          { slug: 'ghost-skill', name: '记账在、文件不在' },
        ],
        files: [],
      });
      expect(r.skills[0]).toEqual({ slug: 'mkt-skill', name: '市场技能', body: '市场技能正文。', dir: cacheDir });
      expect(r.skills[1]).toEqual({ slug: 'ghost-skill', name: '记账在、文件不在', body: '[skill 已不可用]' });
      expect(r.skills[1]).not.toHaveProperty('dir');
      expect(warnSpy).toHaveBeenCalledWith('context-expander：skill 不可用，降级占位', { slug: 'ghost-skill' });
    } finally {
      closeDb();
      if (prevUserData === undefined) delete process.env.AP_USER_DATA_DIR;
      else process.env.AP_USER_DATA_DIR = prevUserData;
      fs.rmSync(userData, { recursive: true, force: true });
    }
  });

  it('SKILL.md 定位得到但读不了（位置上是个目录）→ 降级占位、不带 dir（不抛错）', async () => {
    const r = await expandMessageContext('ws-dir', {
      skills: [{ slug: 'dirmd', name: '读不了' }],
      files: [],
    });
    expect(r.skills).toEqual([{ slug: 'dirmd', name: '读不了', body: '[skill 已不可用]' }]);
    expect(r.skills[0]).not.toHaveProperty('dir');
    expect(warnSpy).toHaveBeenCalledWith('context-expander：SKILL.md 读取失败，降级占位', {
      slug: 'dirmd',
      error: expect.stringMatching(/\S/),
    });
  });

  it.skipIf(cannotMakeUnreadable)('SKILL.md 无读权限 → 同样降级占位、不带 dir（不抛错）', async (ctx) => {
    const locked = path.join(rootA, 'deck', 'SKILL.md');
    fs.chmodSync(locked, 0o000);
    try {
      // 守卫（终审修复波 E9 / 台账 L221）：非 Windows、非 root 但权限位不生效的环境（个别 CI 文件系统 /
      // 安全软件）——chmod 之后再探一次可读性，还读得了就 skip，不硬红
      let stillReadable = true;
      try {
        fs.accessSync(locked, fs.constants.R_OK);
      } catch {
        stillReadable = false;
      }
      if (stillReadable) {
        ctx.skip();
        return;
      }
      const r = await expandMessageContext('ws-dir', {
        skills: [{ slug: 'deck', name: '幻灯片' }],
        files: [],
      });
      expect(r.skills).toEqual([{ slug: 'deck', name: '幻灯片', body: '[skill 已不可用]' }]);
      expect(r.skills[0]).not.toHaveProperty('dir');
      expect(warnSpy).toHaveBeenCalledWith('context-expander：SKILL.md 读取失败，降级占位', {
        slug: 'deck',
        error: expect.stringMatching(/^EACCES/),
      });
    } finally {
      fs.chmodSync(locked, 0o644); // 权限改回去，afterAll 才能删掉临时目录
    }
  });

  it('契约：展开结果经 JSON 往返后由 renderUserContext 直接消费——<skill> 内正文前有技能目录头部（不含文件清单），占位项逐字', async () => {
    const r = await expandMessageContext('ws-dir', {
      skills: [
        { slug: 'deck', name: '幻灯片' },
        { slug: 'gone', name: '已删除' },
      ],
      files: [],
    });
    // 线协议是 JSON（task-config / steer 经 IPC 下发）：往返一次再交给消费点，不经手写构造的中间数据
    const out = renderUserContext(JSON.parse(JSON.stringify(r)) as ExpandedContext);
    expect(out).toContain(`<skill name="幻灯片">\n[技能目录] ${path.join(rootA, 'deck')}\n`);
    expect(out).toContain('readResource(skill="deck", path="references/xxx.md")');
    expect(out).toContain(`python3 "${path.join(rootA, 'deck')}/scripts/xxx.py"`);
    // 头部以空行结尾，其后是原正文
    expect(out).toContain('产物写到工作空间。\n\n先问清主题。\n</skill>');
    // deck 里有 scripts/build.py——@技能 的头部不带文件清单
    expect(out).not.toContain('附带文件');
    expect(out).not.toContain('build.py');
    // 占位项没有 dir：逐字
    expect(out).toContain('<skill name="已删除">\n[skill 已不可用]\n</skill>');
  });
});

// === 跨会话引用 Task 7（spec 2026-09-30 §6）：sessions 指针级展开 ===
// 契约：存在 + 同 workspace → 附元信息的 ExpandedSessionItem；否则 missing
// 降级（快照标题保留）。sessionMeta 为测试注入点（生产由 expander 从 repos
// 构建）；任何查找异常 → missing，绝不阻塞消息派发（永不抛错契约）。
describe('expandMessageContext sessions（跨会话引用）', () => {
  const baseCtx: MessageContext = { skills: [], files: [] };
  const metaOk = {
    workspaceId: 'ws1', title: '设计讨论', kind: 'chat' as const,
    lastMessageAt: 1_700_000_000_000, memberNames: ['用户', 'Coder'], messageCount: 12,
  };

  // 还原文件级 beforeAll 注入的 deps（不能置空——同文件其它 describe 依赖它）
  afterEach(() =>
    setExpanderDeps({
      skillRoots: [path.join(tmpRoot, 'skills')],
      workspaceDir: () => path.join(tmpRoot, 'ws1'),
    }),
  );

  it('存在且同 workspace → 完整 ExpandedSessionItem', async () => {
    setExpanderDeps({ sessionMeta: (id) => (id === 's1' ? { ...metaOk } : null) });
    const out = await expandMessageContext('ws1', {
      ...baseCtx,
      sessions: [{ sessionId: 's1', title: '快照标题' }],
    });
    expect(out.sessions).toEqual([
      { sessionId: 's1', title: '快照标题', kind: 'chat', memberNames: ['用户', 'Coder'], messageCount: 12, lastMessageAt: 1_700_000_000_000, missing: false },
    ]);
  });

  it('不存在 / 跨 workspace → missing 降级（title 保留快照）', async () => {
    setExpanderDeps({
      sessionMeta: (id) => (id === 'gone' ? null : { ...metaOk, workspaceId: '别的' }),
    });
    const out = await expandMessageContext('ws1', {
      ...baseCtx,
      sessions: [
        { sessionId: 'gone', title: '已删会话' },
        { sessionId: 's2', title: '外来会话' },
      ],
    });
    expect(out.sessions?.every((s) => s.missing === true)).toBe(true);
    expect(out.sessions?.[0]?.title).toBe('已删会话');
  });

  it('sessionMeta 抛错 → missing 降级，永不抛错（expander 契约）', async () => {
    setExpanderDeps({
      sessionMeta: () => {
        throw new Error('DB 炸了');
      },
    });
    const out = await expandMessageContext('ws1', {
      ...baseCtx,
      sessions: [{ sessionId: 's3', title: '任意' }],
    });
    expect(out.sessions?.[0]?.missing).toBe(true);
  });

  it('sessions 缺省 / 元素畸形 → 空数组，不影响其余展开', async () => {
    const out = await expandMessageContext('ws1', baseCtx);
    expect(out.sessions).toEqual([]);
    // 元素畸形（I5 元素级防御）：sessionId 非字符串 / 空串 / 缺 title → 跳过不产半截项
    const malformed = {
      ...baseCtx,
      sessions: [123, null, { title: '无 id' }, { sessionId: '', title: '空 id' }],
    } as unknown as MessageContext;
    const out2 = await expandMessageContext('ws1', malformed);
    expect(out2.sessions).toEqual([]);
  });
});

// === 文件夹引用 Task 7（spec §4.4.3）：folders 目录结构清单展开（选择 1） ===
describe('expandMessageContext folders（文件夹引用）', () => {
  const baseCtx: MessageContext = { skills: [], files: [] };
  let folderRoot: string;
  let outsideDir: string;

  beforeAll(() => {
    folderRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-ctx-folders-'));
    const wsDir = path.join(folderRoot, 'ws');
    outsideDir = path.join(folderRoot, 'outside-secret');
    fs.mkdirSync(wsDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, 'top-secret.txt'), 'do not leak');

    // 工作空间根 .gitignore + 子仓祖先 .gitignore + 目标目录嵌套 .gitignore
    fs.writeFileSync(path.join(wsDir, '.gitignore'), '*.tmp\n');
    fs.mkdirSync(path.join(wsDir, 'backend', 'erp-order', 'src', 'main'), { recursive: true });
    fs.mkdirSync(path.join(wsDir, 'backend', 'erp-order', 'docs'), { recursive: true });
    fs.mkdirSync(path.join(wsDir, 'backend', 'erp-order', 'node_modules', 'pkg'), { recursive: true });
    fs.mkdirSync(path.join(wsDir, 'backend', 'erp-order', 'target', 'classes'), { recursive: true });
    fs.mkdirSync(path.join(wsDir, 'backend', 'erp-order', '.git'), { recursive: true });
    fs.writeFileSync(path.join(wsDir, 'backend', '.gitignore'), '*.log\n');
    fs.writeFileSync(path.join(wsDir, 'backend', 'erp-order', '.gitignore'), 'ignored-local.txt\n');

    fs.writeFileSync(path.join(wsDir, 'backend', 'erp-order', 'pom.xml'), '<project/>');
    fs.writeFileSync(path.join(wsDir, 'backend', 'erp-order', 'README.md'), '# erp');
    fs.writeFileSync(path.join(wsDir, 'backend', 'erp-order', 'root-ignored.tmp'), 'tmp');
    fs.writeFileSync(path.join(wsDir, 'backend', 'erp-order', 'ancestor-ignored.log'), 'log');
    fs.writeFileSync(path.join(wsDir, 'backend', 'erp-order', 'ignored-local.txt'), 'local');
    fs.writeFileSync(path.join(wsDir, 'backend', 'erp-order', 'node_modules', 'pkg', 'index.js'), '');
    fs.writeFileSync(path.join(wsDir, 'backend', 'erp-order', 'target', 'classes', 'A.class'), '');
    fs.writeFileSync(path.join(wsDir, 'backend', 'erp-order', '.git', 'HEAD'), 'ref');
    fs.writeFileSync(path.join(wsDir, 'backend', 'erp-order', 'docs', 'spec.md'), '# spec');
    fs.writeFileSync(path.join(wsDir, 'backend', 'erp-order', 'src', 'App.java'), 'class App {}');
    fs.writeFileSync(path.join(wsDir, 'backend', 'erp-order', 'src', 'main', 'Order.java'), 'class Order {}');
    // 内部符号链接指向工作空间外部目录：BFS 绝不可递归进入泄露 top-secret.txt
    fs.symlinkSync(outsideDir, path.join(wsDir, 'backend', 'erp-order', 'inner-ext-link'));

    // 超过 200 项的大目录（205 个文件 + 1 个子目录）
    const hugeDir = path.join(wsDir, 'huge-module');
    fs.mkdirSync(path.join(hugeDir, 'sub'), { recursive: true });
    for (let i = 1; i <= 205; i++) {
      fs.writeFileSync(path.join(hugeDir, `file-${i}.ts`), `export const n = ${i};`);
    }

    // 空目录与全忽略目录
    fs.mkdirSync(path.join(wsDir, 'empty-dir'), { recursive: true });
    fs.mkdirSync(path.join(wsDir, 'all-ignored'), { recursive: true });
    fs.writeFileSync(path.join(wsDir, 'all-ignored', 'a.tmp'), 'ignored by root');
    fs.mkdirSync(path.join(wsDir, 'all-ignored', 'node_modules'), { recursive: true });

    // 普通文件、.git 目录（含内容与 hooks）、工作空间内指向 .git 的符号链接、合法 .github 目录、
    // 指向工作空间外部的顶层符号链接目录、指向工作空间根本身的符号链接、以及内部环路符号链接
    fs.writeFileSync(path.join(wsDir, 'plain-file.txt'), 'hello');
    fs.mkdirSync(path.join(wsDir, '.git', 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(wsDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    fs.writeFileSync(path.join(wsDir, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\n');
    fs.symlinkSync(path.join(wsDir, '.git'), path.join(wsDir, 'alias-git'));
    fs.symlinkSync(
      path.join(wsDir, 'backend', 'erp-order', '.git'),
      path.join(wsDir, 'alias-sub-git'),
    );
    fs.mkdirSync(path.join(wsDir, '.github', 'workflows'), { recursive: true });
    fs.writeFileSync(path.join(wsDir, '.github', 'workflows', 'ci.yml'), 'name: ci\n');
    fs.symlinkSync(outsideDir, path.join(wsDir, 'symlink-outside-dir'));
    fs.symlinkSync(wsDir, path.join(wsDir, 'symlink-to-root'));
    fs.mkdirSync(path.join(wsDir, 'loop-dir'), { recursive: true });
    fs.writeFileSync(path.join(wsDir, 'loop-dir', 'ok.txt'), 'ok');
    fs.symlinkSync(path.join(wsDir, 'loop-dir'), path.join(wsDir, 'loop-dir', 'self-loop'));

    // 多目录上限测试素材（12 个合法目录）
    for (let i = 0; i < 12; i++) {
      fs.mkdirSync(path.join(wsDir, `cap-dir-${i}`), { recursive: true });
    }
  });

  afterAll(() => {
    fs.rmSync(folderRoot, { recursive: true, force: true });
  });

  afterEach(() => {
    setExpanderDeps({
      skillRoots: [path.join(tmpRoot, 'skills')],
      workspaceDir: () => path.join(tmpRoot, 'ws1'),
    });
  });

  const useFolderWs = () => {
    setExpanderDeps({
      skillRoots: [path.join(tmpRoot, 'skills')],
      workspaceDir: () => path.join(folderRoot, 'ws'),
    });
  };

  it('常量契约锁', () => {
    expect(MAX_CONTEXT_FOLDERS).toBe(10);
    expect(MAX_FOLDER_MANIFEST_ENTRIES).toBe(200);
    expect(FOLDER_FALLBACK_TIME_BUDGET_MS).toBe(500);
    expect(FOLDER_FALLBACK_VISIT_CAP).toBe(20_000);
  });

  it('正常目录展开：排除多级 .gitignore 与构建产物，子目录带尾 /，浅层优先排序且不进入符号链接目录', async () => {
    useFolderWs();
    const out = await expandMessageContext('ws-folder', {
      ...baseCtx,
      folders: [{ path: 'backend/erp-order/' }],
    });

    expect(out.folders).toHaveLength(1);
    const item = out.folders![0]!;
    expect(item.path).toBe('backend/erp-order');
    expect(item.missing).toBe(false);
    expect(item.truncated).toBe(false);
    // 被忽略与构建产物均排除
    expect(item.entries.some((e) => e.includes('node_modules'))).toBe(false);
    expect(item.entries.some((e) => e.includes('target'))).toBe(false);
    expect(item.entries.some((e) => e.includes('.git'))).toBe(false);
    expect(item.entries.some((e) => e.includes('root-ignored.tmp'))).toBe(false);
    expect(item.entries.some((e) => e.includes('ancestor-ignored.log'))).toBe(false);
    expect(item.entries.some((e) => e.includes('ignored-local.txt'))).toBe(false);
    // 内部符号链接目录不递归，绝不泄露外部文件
    expect(item.entries.some((e) => e.includes('top-secret.txt'))).toBe(false);

    // 浅层优先（depth 0 目录 → depth 0 文件 → depth 1 目录 → depth 1 文件 → depth 2 文件）
    expect(item.entries).toEqual([
      'docs/',
      'src/',
      'inner-ext-link',
      'pom.xml',
      'README.md',
      'src/main/',
      'docs/spec.md',
      'src/App.java',
      'src/main/Order.java',
    ]);
    expect(item.totalDirs).toBe(3); // docs, src, src/main
    expect(item.totalFiles).toBe(6); // inner-ext-link, pom.xml, README.md, docs/spec.md, src/App.java, src/main/Order.java
  });

  it('超过 200 项时截断至 200 项并置 truncated=true，总计反映完整扫描数', async () => {
    useFolderWs();
    const out = await expandMessageContext('ws-folder', {
      ...baseCtx,
      folders: [{ path: 'huge-module' }],
    });
    const item = out.folders![0]!;
    expect(item.missing).toBe(false);
    expect(item.truncated).toBe(true);
    expect(item.entries).toHaveLength(MAX_FOLDER_MANIFEST_ENTRIES);
    expect(item.entries[0]).toBe('sub/'); // 同层目录优先
    expect(item.entries[1]).toBe('file-1.ts'); // 自然序：file-2 在 file-10 前
    expect(item.entries[2]).toBe('file-2.ts');
    expect(item.totalDirs).toBe(1);
    expect(item.totalFiles).toBe(205);
  });

  it('空目录与全部被忽略目录返回 entries=[] 且 missing=false、truncated=false', async () => {
    useFolderWs();
    const out = await expandMessageContext('ws-folder', {
      ...baseCtx,
      folders: [{ path: 'empty-dir' }, { path: 'all-ignored' }],
    });
    expect(out.folders).toEqual([
      { path: 'empty-dir', entries: [], totalFiles: 0, totalDirs: 0, truncated: false, missing: false },
      { path: 'all-ignored', entries: [], totalFiles: 0, totalDirs: 0, truncated: false, missing: false },
    ]);
  });

  it('安全边界（Review Focus #4）：不存在 / 普通文件 / ../ 越界 / . / ./ / 绝对路径 / 符号链接逃逸 / 指向根符号链接 / .git 一律降级 missing=true 且不抛错不泄密', async () => {
    useFolderWs();
    const out = await expandMessageContext('ws-folder', {
      ...baseCtx,
      folders: [
        { path: 'not-exist-dir' },
        { path: 'plain-file.txt' },
        { path: '../outside-secret' },
        { path: '/etc' },
        { path: '.' },
        { path: '..' },
        { path: 'symlink-outside-dir' },
        { path: 'symlink-to-root' },
        { path: '.git' },
      ],
    });
    expect(out.folders).toHaveLength(9);
    for (const f of out.folders!) {
      expect(f.missing, f.path).toBe(true);
      expect(f.entries, f.path).toEqual([]);
      expect(f.totalFiles, f.path).toBe(0);
      expect(f.totalDirs, f.path).toBe(0);
      expect(f.truncated, f.path).toBe(false);
    }

    // 单独验证 './' 与 '' 同样降级 missing=true（避免被同批次 '.' 去重掩盖）
    const outSlash = await expandMessageContext('ws-folder', {
      ...baseCtx,
      folders: [{ path: './' }, { path: '' }],
    });
    expect(outSlash.folders).toEqual([
      { path: '.', entries: [], totalFiles: 0, totalDirs: 0, truncated: false, missing: true },
      { path: '', entries: [], totalFiles: 0, totalDirs: 0, truncated: false, missing: true },
    ]);

    // 内部目录含指向自身的符号链接环：BFS 不跟随 symlink 目录，有限结束且正常列出其余文件
    const outLoop = await expandMessageContext('ws-folder', {
      ...baseCtx,
      folders: [{ path: 'loop-dir' }],
    });
    expect(outLoop.folders).toEqual([
      {
        path: 'loop-dir',
        entries: ['ok.txt', 'self-loop'],
        totalFiles: 2,
        totalDirs: 0,
        truncated: false,
        missing: false,
      },
    ]);
  });

  it('安全边界（.git 绕过回归锁）：工作空间内指向 .git 的符号链接与子仓 .git 均降级 missing=true 且不泄密；.github 仍放行', async () => {
    useFolderWs();
    const out = await expandMessageContext('ws-folder', {
      ...baseCtx,
      folders: [
        { path: 'alias-git' },
        { path: 'alias-git/hooks' },
        { path: 'alias-sub-git' },
        { path: 'backend/erp-order/.git' },
        { path: '.github' },
      ],
    });

    // 前 4 项（指向根 .git 及其子目录的符号链接、指向子仓 .git 的符号链接、多仓子目录 .git）一律降级 missing=true
    for (const f of out.folders!.slice(0, 4)) {
      expect(f.missing, f.path).toBe(true);
      expect(f.entries, f.path).toEqual([]);
      expect(f.totalFiles, f.path).toBe(0);
      expect(f.totalDirs, f.path).toBe(0);
      expect(f.truncated, f.path).toBe(false);
    }

    // 正向对照：.github 不是 .git，仍允许正常展开
    expect(out.folders![4]).toEqual({
      path: '.github',
      entries: ['workflows/', 'workflows/ci.yml'],
      totalFiles: 1,
      totalDirs: 1,
      truncated: false,
      missing: false,
    });
  });

  it('workspaceId=null / workspaceDir 抛错 / 畸形元素均不抛错', async () => {
    const outNull = await expandMessageContext(null, {
      ...baseCtx,
      folders: [{ path: 'backend/erp-order' }],
    });
    expect(outNull.folders).toEqual([
      { path: 'backend/erp-order', entries: [], totalFiles: 0, totalDirs: 0, truncated: false, missing: true },
    ]);

    setExpanderDeps({
      skillRoots: [path.join(tmpRoot, 'skills')],
      workspaceDir: () => {
        throw new Error('db crashed');
      },
    });
    const outErr = await expandMessageContext('ws-folder', {
      ...baseCtx,
      folders: [{ path: 'backend/erp-order' }],
    });
    expect(outErr.folders?.[0]?.missing).toBe(true);

    useFolderWs();
    const outMalformed = await expandMessageContext('ws-folder', {
      ...baseCtx,
      folders: [123, null, {}, { path: ['bad'] }, { path: 'empty-dir' }],
    } as unknown as MessageContext);
    expect(outMalformed.folders).toEqual([
      { path: 'empty-dir', entries: [], totalFiles: 0, totalDirs: 0, truncated: false, missing: false },
    ]);
  });

  it('去重（含尾斜杠等价）与上限截断至 10 个文件夹', async () => {
    useFolderWs();
    const folders = [
      { path: 'cap-dir-0/' },
      { path: 'cap-dir-0' },
      ...Array.from({ length: 12 }, (_, i) => ({ path: `cap-dir-${i}` })),
    ];
    const out = await expandMessageContext('ws-folder', { ...baseCtx, folders });
    expect(out.folders).toHaveLength(MAX_CONTEXT_FOLDERS);
    expect(out.folders!.map((f) => f.path)).toEqual(
      Array.from({ length: 10 }, (_, i) => `cap-dir-${i}`),
    );
  });

  it('快路径：合法目录优先使用 listFolderManifest；返回 null 或抛错时降级磁盘 BFS；非法/非目录绝不调用快路径', async () => {
    const fastSpy = vi.fn(async (_wsId: string, rel: string, max: number) => {
      if (rel === 'backend/erp-order') {
        expect(max).toBe(MAX_FOLDER_MANIFEST_ENTRIES);
        return {
          entries: ['fast-dir/', 'fast-file.ts'],
          totalFiles: 1,
          totalDirs: 1,
          truncated: false,
        };
      }
      if (rel === 'empty-dir') {
        throw new Error('worker ipc broken');
      }
      return null;
    });

    setExpanderDeps({
      skillRoots: [path.join(tmpRoot, 'skills')],
      workspaceDir: () => path.join(folderRoot, 'ws'),
      listFolderManifest: fastSpy,
    });

    const out = await expandMessageContext('ws-folder', {
      ...baseCtx,
      folders: [
        { path: 'backend/erp-order/' },
        { path: 'empty-dir' },
        { path: 'loop-dir' },
        { path: 'not-exist-dir' },
        { path: 'plain-file.txt' },
        { path: 'symlink-outside-dir' },
        { path: '../outside-secret' },
        { path: 'alias-git' },
        { path: 'backend/erp-order/.git' },
      ],
    });

    // 1. 合法目录命中快路径
    expect(out.folders![0]).toEqual({
      path: 'backend/erp-order',
      entries: ['fast-dir/', 'fast-file.ts'],
      totalFiles: 1,
      totalDirs: 1,
      truncated: false,
      missing: false,
    });
    // 2. 快路径抛错时降级磁盘 BFS 仍成功返回
    expect(out.folders![1]).toEqual({
      path: 'empty-dir',
      entries: [],
      totalFiles: 0,
      totalDirs: 0,
      truncated: false,
      missing: false,
    });
    // 3. 快路径返回 null（索引未就绪）时降级磁盘 BFS 返回真实磁盘内容
    expect(out.folders![2]).toEqual({
      path: 'loop-dir',
      entries: ['ok.txt', 'self-loop'],
      totalFiles: 2,
      totalDirs: 0,
      truncated: false,
      missing: false,
    });
    // 4. 非法 / 不存在 / 文件 / 符号链接逃逸路径在 stat 核验前拦截，绝不触达过期索引快路径
    expect(out.folders!.slice(3).every((f) => f.missing)).toBe(true);
    expect(fastSpy).toHaveBeenCalledTimes(3);
    expect(fastSpy).toHaveBeenNthCalledWith(1, 'ws-folder', 'backend/erp-order', MAX_FOLDER_MANIFEST_ENTRIES);
    expect(fastSpy).toHaveBeenNthCalledWith(2, 'ws-folder', 'empty-dir', MAX_FOLDER_MANIFEST_ENTRIES);
    expect(fastSpy).toHaveBeenNthCalledWith(3, 'ws-folder', 'loop-dir', MAX_FOLDER_MANIFEST_ENTRIES);
  });

  it('proxy 模式下兜底 BFS 经 wsFs.readFile 解密密文 .gitignore 并生效；解密失败保持永不抛错', async () => {
    const cipherHead = Buffer.from(
      '62142365DA00260100000001452D536166654E65740000004C4F434B',
      'hex',
    );
    const encDir = path.join(folderRoot, 'ws', 'enc-proxy-dir');
    fs.mkdirSync(encDir, { recursive: true });
    fs.writeFileSync(path.join(encDir, '.gitignore'), cipherHead);
    fs.writeFileSync(path.join(encDir, 'secret.enc'), 'cipher-body');
    fs.writeFileSync(path.join(encDir, 'visible.ts'), 'export const visible = 1;');

    try {
      useFolderWs();

      // 1. direct 模式：未接线 readEncryptedFallback，密文 .gitignore 被跳过，两文件均出现
      __closeFileIoForTest();
      const directOut = await expandMessageContext('ws-folder', {
        ...baseCtx,
        folders: [{ path: 'enc-proxy-dir' }],
      });
      expect(directOut.folders![0]).toEqual({
        path: 'enc-proxy-dir',
        entries: ['secret.enc', 'visible.ts'],
        totalFiles: 2,
        totalDirs: 0,
        truncated: false,
        missing: false,
      });

      // 2. proxy 模式：经 wsFs.readFile（ContentIo）解密密文 .gitignore，*.enc 规则生效
      const readFileSpy = vi.fn(async (_absPath: string) => Buffer.from('*.enc\n', 'utf-8'));
      const fakeProxyIo: ContentIo = {
        readFile: readFileSpy,
        readFiles: async (ps) => Promise.all(ps.map((p) => readFileSpy(p))),
        writeFile: async () => undefined,
      };
      getFileIoService().applySettings(resolveFileIoSettings({ mode: 'proxy' }));
      setDefaultContentIo(fakeProxyIo);

      const proxyOut = await expandMessageContext('ws-folder', {
        ...baseCtx,
        folders: [{ path: 'enc-proxy-dir' }],
      });
      expect(readFileSpy).toHaveBeenCalledTimes(1);
      expect(proxyOut.folders![0]).toEqual({
        path: 'enc-proxy-dir',
        entries: ['visible.ts'],
        totalFiles: 1,
        totalDirs: 0,
        truncated: false,
        missing: false,
      });

      // 3. proxy 解密异常：安全跳过密文 .gitignore 且 expandMessageContext 永不抛错
      const failingIo: ContentIo = {
        readFile: async () => {
          throw new Error('proxy worker timeout');
        },
        readFiles: async () => {
          throw new Error('proxy worker timeout');
        },
        writeFile: async () => undefined,
      };
      setDefaultContentIo(failingIo);

      const degradedOut = await expandMessageContext('ws-folder', {
        ...baseCtx,
        folders: [{ path: 'enc-proxy-dir' }],
      });
      expect(degradedOut.folders![0]).toEqual({
        path: 'enc-proxy-dir',
        entries: ['secret.enc', 'visible.ts'],
        totalFiles: 2,
        totalDirs: 0,
        truncated: false,
        missing: false,
      });
    } finally {
      __closeFileIoForTest();
      fs.rmSync(encDir, { recursive: true, force: true });
    }
  });

  it('存量无 folders 的 MessageContext 返回 folders=[] 且 skills/files 契约不变', async () => {
    const r = await expandMessageContext(wsId, {
      skills: [{ slug: 'demo', name: '演示技能' }],
      files: [{ path: 'a.ts' }],
    });
    expect(r.folders).toEqual([]);
    expect(r.skills[0]!.body).toContain('技能正文。');
    expect(r.files[0]!.content).toBe('export const a = 1;');
  });
});

// === 技能上下文跨回合持久化（spec 2026-12-24 §4.1）：历史重放用的技能引用展开 ===
// 契约：按引用重新展开（总是当前 SKILL.md 内容）；未命中降级 [skill 已不可用]（不带 dir）
// + 一条 warn；非法 slug 跳过；name 非字符串或空串回落 slug。同步、只读。
describe('expandSkillsForHistory（历史重放：按引用重新展开）', () => {
  let skillRoot: string;
  let warnSpy: MockInstance<typeof logger.warn>;

  beforeAll(() => {
    skillRoot = path.join(tmpRoot, 'skills');
  });

  beforeEach(() => {
    warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    setExpanderDeps({ skillRoots: [skillRoot], workspaceDir: () => null });
  });

  afterEach(() => {
    warnSpy.mockRestore();
    // 还原文件级 beforeAll 注入的 deps（同文件其它 describe 依赖它）
    setExpanderDeps({
      skillRoots: [path.join(tmpRoot, 'skills')],
      workspaceDir: () => path.join(tmpRoot, 'ws1'),
    });
  });

  it('命中：name/body 来自当前 SKILL.md，dir 为技能目录', () => {
    const out = expandSkillsForHistory([{ slug: 'demo', name: '旧名' }]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ slug: 'demo', name: '演示技能', body: '技能正文。' });
    expect(out[0]!.dir).toBe(path.join(skillRoot, 'demo'));
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('未命中：降级 [skill 已不可用]、不带 dir、name 回落引用展示名或 slug，并留一条 warn', () => {
    const out = expandSkillsForHistory([{ slug: 'ghost', name: '幽灵' }, { slug: 'ghost2' }]);
    expect(out[0]).toEqual({ slug: 'ghost', name: '幽灵', body: '[skill 已不可用]' });
    expect(out[1]).toEqual({ slug: 'ghost2', name: 'ghost2', body: '[skill 已不可用]' });
    expect(out[0]).not.toHaveProperty('dir');
    expect(out[1]).not.toHaveProperty('dir');
    expect(warnSpy).toHaveBeenCalledTimes(2);
    expect(warnSpy).toHaveBeenCalledWith('context-expander：skill 不可用，降级占位', { slug: 'ghost' });
    expect(warnSpy).toHaveBeenCalledWith('context-expander：skill 不可用，降级占位', { slug: 'ghost2' });
  });

  it('name 为空串 / 非字符串时回落 slug（不抛错）', () => {
    const out = expandSkillsForHistory([
      { slug: 'ghost', name: '' },
      { slug: 'ghost2', name: 123 },
    ]);
    expect(out.map((x) => x.name)).toEqual(['ghost', 'ghost2']);
  });

  it('防御：非字符串 slug / 空串 / 含 .. 或路径分隔符 → 跳过；空数组 → []', () => {
    expect(
      expandSkillsForHistory([
        { slug: '../etc' },
        { slug: 'a/b' },
        { slug: 'a\\b' },
        { slug: '' },
        { slug: 42 },
        null as never,
      ]),
    ).toEqual([]);
    expect(expandSkillsForHistory([])).toEqual([]);
    // 非法 slug 直接跳过，不进入「不可用占位」分支（不产半截项、不留占位 warn）
    expect(warnSpy).not.toHaveBeenCalled();
  });
});
