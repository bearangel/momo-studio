// electron/tests/skill/form-create.test.ts
//
// 表单创建 skill（resource:createSkill）测试：与 zip 上传同布局（<skillsDir>/<slug>/SKILL.md + .sha256）
// listInstalled 据此自动识别 source='custom'。slug 冲突覆盖（与 zip 同语义）。
// skillsDir 参数供测试注入——不依赖 getSkillsDir() 默认路径。
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createSkillFromForm } from '../../src/main/skill/form-create';
import { closeDb, runMigrations } from '../../src/main/storage/db';
import { getSkillCategoryMap } from '../../src/main/storage/skill-categories/repo';

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'momo-skill-create-'));
}

describe('createSkillFromForm', () => {
  it('生成 SKILL.md（frontmatter+正文）与 .sha256 标记，返回 UploadedSkill', () => {
    const dir = tmpDir();
    const out = createSkillFromForm(
      { name: 'My Cool Skill', description: '描述：含冒号', body: '# 正文\n内容' },
      dir,
    );
    expect(out).toEqual({ slug: 'my-cool-skill', name: 'My Cool Skill', description: '描述：含冒号' });
    const md = fs.readFileSync(path.join(dir, 'my-cool-skill', 'SKILL.md'), 'utf-8');
    expect(md).toContain('name: "My Cool Skill"');
    expect(md).toContain('description: "描述：含冒号"');
    expect(md).toContain('# 正文');
    expect(fs.existsSync(path.join(dir, 'my-cool-skill', '.sha256'))).toBe(true);
  });

  it('同名重复创建覆盖旧目录（幂等语义与 zip 上传一致）', () => {
    const dir = tmpDir();
    createSkillFromForm({ name: 'dup', description: 'd', body: 'v1' }, dir);
    createSkillFromForm({ name: 'dup', description: 'd', body: 'v2' }, dir);
    const md = fs.readFileSync(path.join(dir, 'dup', 'SKILL.md'), 'utf-8');
    expect(md).toContain('v2');
  });

  it('空 name / 空 description / 空正文抛中文错误', () => {
    const dir = tmpDir();
    expect(() => createSkillFromForm({ name: '', description: 'd', body: 'b' }, dir)).toThrow('name 不能为空');
    expect(() => createSkillFromForm({ name: 'n', description: '', body: 'b' }, dir)).toThrow('description 不能为空');
    expect(() => createSkillFromForm({ name: 'n', description: 'd', body: ' ' }, dir)).toThrow('正文不能为空');
  });

  it('name 无法生成合法 slug 时抛错', () => {
    const dir = tmpDir();
    expect(() => createSkillFromForm({ name: '***', description: 'd', body: 'b' }, dir)).toThrow('无法从名称生成合法 slug');
  });

  it('覆盖时清空旧目录（zip 来源同名 skill 的附加文件不遗留）', () => {
    const dir = tmpDir();
    const skillDir = path.join(dir, 'dup');
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), 'old');
    fs.writeFileSync(path.join(skillDir, 'scripts-tool.sh'), 'stale asset');
    createSkillFromForm({ name: 'dup', description: 'd', body: 'new' }, dir);
    expect(fs.existsSync(path.join(skillDir, 'scripts-tool.sh'))).toBe(false);
    expect(fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf-8')).toContain('new');
    expect(fs.existsSync(path.join(skillDir, '.sha256'))).toBe(true);
  });
});

// ─── 可选分类（任务 5）──────────────────────────────────────────────────────
// 语义三处统一：留空（undefined / 空串 / 全空白）= 不改动已有分类；新技能留空
// 由读侧按来源派生「未分类」。分类名校验先于一切写盘。夹具走真实迁移链 + 真实
// 分类 repo（只注入 skillsDir，不 mock 任何模块）。
describe('createSkillFromForm — 可选分类', () => {
  let dbRoot: string;

  beforeEach(() => {
    dbRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-skill-create-db-'));
    process.env.AP_USER_DATA_DIR = dbRoot;
    runMigrations();
  });

  afterEach(() => {
    closeDb();
    fs.rmSync(dbRoot, { recursive: true, force: true });
    delete process.env.AP_USER_DATA_DIR;
  });

  it('带 category：写文件成功后记分类（分类名 trim 后落库）', () => {
    const dir = tmpDir();
    const out = createSkillFromForm(
      { name: 'Cat Skill', description: 'd', body: 'b', category: '  数据库  ' },
      dir,
    );
    expect(out.slug).toBe('cat-skill');
    expect(fs.existsSync(path.join(dir, 'cat-skill', 'SKILL.md'))).toBe(true);
    expect(getSkillCategoryMap().get('custom:cat-skill')).toBe('数据库');
  });

  it('留空（缺省 / 空串 / 全空白）：不记分类，覆盖安装也不改动已有分类', () => {
    const dir = tmpDir();
    // 新技能留空 → 无分类行（读侧按来源派生「未分类」）
    createSkillFromForm({ name: 'fresh', description: 'd', body: 'b' }, dir);
    expect(getSkillCategoryMap().has('custom:fresh')).toBe(false);

    // 已有分类的技能：覆盖安装时留空 → 旧分类不被改动
    createSkillFromForm({ name: 'kept', description: 'd', body: 'v1', category: '已有' }, dir);
    createSkillFromForm({ name: 'kept', description: 'd', body: 'v2' }, dir);
    createSkillFromForm({ name: 'kept', description: 'd', body: 'v3', category: '' }, dir);
    createSkillFromForm({ name: 'kept', description: 'd', body: 'v4', category: '   ' }, dir);
    expect(getSkillCategoryMap().get('custom:kept')).toBe('已有');
    expect(fs.readFileSync(path.join(dir, 'kept', 'SKILL.md'), 'utf-8')).toContain('v4');

    // F2 修复波：null 与留空同口径——不报错、不动已有分类行
    createSkillFromForm(
      { name: 'kept', description: 'd', body: 'v5', category: null as unknown as string },
      dir,
    );
    expect(getSkillCategoryMap().get('custom:kept')).toBe('已有');
    expect(fs.readFileSync(path.join(dir, 'kept', 'SKILL.md'), 'utf-8')).toContain('v5');
  });

  it('非法分类名：校验先于写盘（新 slug 不建目录；已有目录不被清空；无分类行）', () => {
    const dir = tmpDir();
    // 新 slug：目录与分类表都零写入
    expect(() =>
      createSkillFromForm({ name: 'bad-new', description: 'd', body: 'b', category: '坏\n名' }, dir),
    ).toThrow(/分类/);
    expect(fs.existsSync(path.join(dir, 'bad-new'))).toBe(false);
    expect(getSkillCategoryMap().has('custom:bad-new')).toBe(false);

    // 已有目录：校验先于清空（旧文件仍在）
    const existing = path.join(dir, 'bad-old');
    fs.mkdirSync(existing, { recursive: true });
    fs.writeFileSync(path.join(existing, 'old.txt'), 'keep');
    expect(() =>
      createSkillFromForm(
        { name: 'bad-old', description: 'd', body: 'b', category: '字'.repeat(41) },
        dir,
      ),
    ).toThrow(/分类/);
    expect(fs.readFileSync(path.join(existing, 'old.txt'), 'utf-8')).toBe('keep');
    expect(getSkillCategoryMap().has('custom:bad-old')).toBe(false);
  });
});
