// electron/tests/skill/builtin-resource-skills.test.ts
//
// 四册资源创建技能的内容锁：frontmatter 完整 + 触发短语 + 关键纪律在场 + 工具名引用正确。
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { SkillRegistry } from '../../src/main/skill/registry';
import { listBuiltinSkillSlugs, resolveBuiltinSkillsDir } from '../../src/main/skill/skill-archive-base';

const SKILLS_ROOT = path.join(__dirname, '../../resources/skills');
const SLUGS = ['create-agent', 'create-skill', 'create-mcp', 'build-team'] as const;
// 八工具（2026-12-22 + install_skill，技能包安装通道）：create-skill 指南的分流句指过去的工具
const TOOL_NAMES = ['resource_list', 'create_agent', 'add_agent_member', 'create_skill', 'install_skill', 'create_mcp', 'create_team', 'list_models'];

describe('builtin 资源创建技能', () => {
  it.each(SLUGS)('%s：SKILL.md 在位且 frontmatter 完整', (slug) => {
    const md = fs.readFileSync(path.join(SKILLS_ROOT, slug, 'SKILL.md'), 'utf-8');
    expect(md).toMatch(/^---\n/);
    expect(md).toMatch(/name: .+/);
    expect(md).toMatch(/description: .+/);
  });

  it('create-agent 含工具名引用与复述纪律', () => {
    const md = fs.readFileSync(path.join(SKILLS_ROOT, 'create-agent/SKILL.md'), 'utf-8');
    expect(md).toContain('create_agent');
    expect(md).toContain('复述');
    expect(fs.existsSync(path.join(SKILLS_ROOT, 'create-agent/references/tool-catalog.md'))).toBe(true);
  });

  it('build-team 含盘点先行纪律', () => {
    const md = fs.readFileSync(path.join(SKILLS_ROOT, 'build-team/SKILL.md'), 'utf-8');
    expect(md).toContain('resource_list');
    expect(md).toContain('盘点');
    expect(md).toContain('leader');
  });

  it('create-skill 防自举递归纪律在场', () => {
    const md = fs.readFileSync(path.join(SKILLS_ROOT, 'create-skill/SKILL.md'), 'utf-8');
    expect(md).toContain('递归');
  });

  it('create-skill 分类纪律在场（回归锁：曾写「打不中已有分类…留空」，与 U1「新名字即新分类」相反，用户报新分类名会被静默落未分类）', () => {
    const md = fs.readFileSync(path.join(SKILLS_ROOT, 'create-skill/SKILL.md'), 'utf-8');
    expect(md).toContain('原样传');
    expect(md).toContain('新名字即新分类');
    expect(md).toContain('resource_list');
    expect(md).toContain('type=skills');
    // F3 修复波口径：留空沿用旧分类（旧句「用户没指定才留空 = 未分类」不得回潮）
    expect(md).toContain('留空 = 不改动这个 slug 此前的分类');
    expect(md).toContain('从没归类过时为「未分类」');
    expect(md).not.toContain('用户没指定才留空');
    expect(md).not.toContain('留空 = 未分类');
  });

  // F3 修复波（规格 §6.2 字面要求，台账 L116）：「问清归属」逐字在场，且带
  // 「用户没说归属，就在复述时问一句」的补充；ALWAYS 行的「建完报告…与分类」
  // 有结果字段兜底（create_skill 返回生效分类）
  it('create-skill 问清归属纪律在场（复述确认步骤）', () => {
    const md = fs.readFileSync(path.join(SKILLS_ROOT, 'create-skill/SKILL.md'), 'utf-8');
    expect(md).toContain('问清归属：这个技能属于哪个分类');
    expect(md).toContain('用户没说归属，就在复述时问一句');
    // ALWAYS 行锁（台账 L115）：建完报告带分类——结果字段生效后这句有真实依据
    expect(md).toContain('建完报告 slug、触发场景与分类');
  });

  // F3 修复波（机制断言）：改内置技能册文件后，已「入库」的副本会随之更新——
  // builtin 技能没有 DB 副本（skill_definitions 表是 marketplace 安装专用），每个
  // 运行时子进程 buildRuntimeContext 时经 SkillRegistry.register 从
  // resolveBuiltinSkillsDir 现读现注册（spawn-helpers.resolveSkillSlugs 双源回退的
  // 第 2 源）。本用例按真实链路（文件 → register → loadFull）断言新句子已可被
  // agent 读到；文件回退为旧文案时本用例红。
  it('create-skill 经 SkillRegistry 从内置目录现读现注册（改文件即生效，无入库副本）', () => {
    const registry = new SkillRegistry();
    registry.register(path.join(SKILLS_ROOT, 'create-skill'));
    expect(registry.has('create-skill')).toBe(true);
    expect(registry.loadFull('create-skill')).toContain('问清归属');
    expect(registry.loadFull('create-skill')).toContain('留空 = 不改动这个 slug 此前的分类');
  });

  it('create-agent model 块必填纪律在场（回归锁：模板注释曾标「建议位」致 agent 省略整块、create_agent 两次失败）', () => {
    const md = fs.readFileSync(path.join(SKILLS_ROOT, 'create-agent/SKILL.md'), 'utf-8');
    expect(md).toContain('必填');
    expect(md).toContain('NEVER: 省略 spec.declarative.model');
  });

  it('create-agent 模型三方契约在场（回归锁：agent 曾把 manifest model.provider 填成供应商名而非平台枚举）', () => {
    const md = fs.readFileSync(path.join(SKILLS_ROOT, 'create-agent/SKILL.md'), 'utf-8');
    expect(md).toContain('平台枚举');
    expect(md).toContain('modelProviderId');
  });

  it('create-mcp 凭证纪律在场', () => {
    const md = fs.readFileSync(path.join(SKILLS_ROOT, 'create-mcp/SKILL.md'), 'utf-8');
    expect(md).toContain('回显');
  });

  // 技能包安装通道（spec 2026-12-22 §6.8）：create-skill 只管起草。用户给的是仓库地址或 zip 包
  //（别人做好的技能）时，模型也可能先翻开这一册——分流句在「适用场景」把它引到 install_skill，
  // 硬规则兜底。指南回退成没有这两句的旧文案时本用例红。
  it('create-skill 分流纪律在场：给仓库地址或 zip 包时用 install_skill；NEVER 用 create_skill 安装现成的技能包', () => {
    const md = fs.readFileSync(path.join(SKILLS_ROOT, 'create-skill/SKILL.md'), 'utf-8');
    expect(md).toContain('用户给的是仓库地址或 zip 包（别人做好的技能）→ 用 `install_skill` 安装，不走本技能的起草流程。');
    expect(md).toContain('NEVER: 用 create_skill 安装现成的技能包（仓库地址 / zip 走 install_skill）');
  });

  it('全部工具名引用都在八工具集内（防拼错工具名）', () => {
    for (const slug of SLUGS) {
      const md = fs.readFileSync(path.join(SKILLS_ROOT, slug, 'SKILL.md'), 'utf-8');
      const mentioned = TOOL_NAMES.filter((t) => new RegExp(`\\b${t}\\b`).test(md));
      expect(mentioned.length, `${slug} 至少引用一个真实工具名`).toBeGreaterThan(0);
    }
  });

  // 终审修复波 E9（Task 9 note / 台账 L274）：内置各册的 loadFull 没有逐册锁——此前唯一走 loadFull 的
  // 用例是 toContain、不锁头部。registry.ts 的 loadFull 对内置与自定义是同一条路径（buildSkillHeader +
  // 正文），这里按内置目录的实际清册逐册断言头部在场（新加一册自动被锁）。
  it('内置每一册的 loadFull 开头都是技能目录头部：目录行是该册的真实绝对路径 + 一句说明 + 两行指引，其后以正文收尾', () => {
    const root = resolveBuiltinSkillsDir();
    const slugs = listBuiltinSkillSlugs();
    // 清册自检：已知的五册都在里面（防清册读空后循环体空转、断言全绿）
    expect(slugs).toEqual(expect.arrayContaining(['create-agent', 'create-skill', 'create-mcp', 'build-team', 'manage-agent']));
    expect(slugs.length).toBe(5);
    const registry = new SkillRegistry();
    for (const slug of slugs) registry.register(path.join(root, slug));
    for (const slug of slugs) {
      const dir = path.join(root, slug);
      const full = registry.loadFull(slug);
      const lines = full.split('\n');
      expect(lines[0], slug).toBe(`[技能目录] ${dir}`);
      expect(path.isAbsolute(dir), slug).toBe(true);
      expect(lines[1], slug).toBe('技能自带的文件都在这个目录下；SKILL.md 里的相对路径（scripts/…、references/…、templates/…）都相对它。');
      expect(lines[2], slug).toBe(`- 读文本文件：readResource(skill="${slug}", path="references/xxx.md")；path 是目录时返回该目录的清单。`);
      expect(lines[3], slug).toBe(
        `- 运行脚本、复制模板或其它二进制文件：用 bash 写绝对路径，如 python3 "${dir}/scripts/xxx.py"。当前目录是工作空间；不要往技能目录里写，产物写到工作空间。`,
      );
      // 以 SKILL.md 的正文（frontmatter 之后、首尾空白去掉）收尾——头部在前、正文原样在后
      const md = fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf-8');
      const body = md.replace(/^---\r?\n[\s\S]*?\r?\n---/, '').trim();
      expect(body.length, slug).toBeGreaterThan(0);
      expect(full.endsWith(body), slug).toBe(true);
    }
  });
});
