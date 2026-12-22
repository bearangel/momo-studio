// electron/tests/skill/registry.test.ts
//
// SkillRegistry 三层渐进式披露集成测试：
// register → getIndex (L1) → loadFull (L2) → loadResource (L3)。

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { SkillRegistry } from '../../src/main/skill/registry';

const tmpDir = path.join(os.tmpdir(), `ap-skill-test-${Date.now()}`);

beforeEach(() => {
  fs.mkdirSync(tmpDir, { recursive: true });
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('skill/registry', () => {
  it('register + getIndex + loadFull 三层渐进式披露', () => {
    // 创建测试 skill 目录
    const skillDir = path.join(tmpDir, 'test-skill');
    fs.mkdirSync(skillDir);
    fs.writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      '---\nname: test-skill\ndescription: 测试技能\nversion: 1.0.0\n---\n\n# 正文内容\n步骤1',
    );

    const registry = new SkillRegistry();
    const def = registry.register(skillDir);
    expect(def.slug).toBe('test-skill');

    // Layer 1: 索引
    const index = registry.getIndex();
    expect(index).toContain('test-skill');
    expect(index).toContain('测试技能');

    // Layer 2: 正文
    const body = registry.loadFull('test-skill');
    expect(body).toContain('正文内容');

    // 检查
    expect(registry.has('test-skill')).toBe(true);
    expect(registry.has('nonexistent')).toBe(false);
    expect(registry.list()).toHaveLength(1);
  });

  // 2026-12-22 §6.5：loadFull 从「正文」变为「头部 + 正文」——头部给出技能目录与附带文件
  // 清单（bundled-files.ts），模型才知道 SKILL.md 里的 scripts/… 相对哪个目录
  it('loadFull 以 [技能目录] <cachePath> 开头、含清单行、原正文完整跟在头部之后', () => {
    const skillDir = path.join(tmpDir, 'header-skill');
    fs.mkdirSync(path.join(skillDir, 'refs'), { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      '---\nname: header-skill\ndescription: 带目录\n---\n# 正文内容\n步骤1',
    );
    fs.writeFileSync(path.join(skillDir, 'refs', 'checklist.md'), '# 检查清单\n');

    const registry = new SkillRegistry();
    registry.register(skillDir);
    const full = registry.loadFull('header-skill');

    // 第一行是技能目录：cachePath 原样输出（不解析符号链接——tmpdir 在 macOS 上是链接）
    expect(full.startsWith(`[技能目录] ${skillDir}\n`)).toBe(true);
    // 清单行在头部里
    const header = full.slice(0, full.length - '# 正文内容\n步骤1'.length);
    expect(header.split('\n')).toContain('refs/（1）');
    expect(header.split('\n')).toContain('  checklist.md（15）'); // '# 检查清单\n' 的 UTF-8 字节数
    // 头部以空行结尾；原正文一字不差、只出现一次
    expect(full.endsWith('\n\n# 正文内容\n步骤1')).toBe(true);
    expect(full.match(/# 正文内容/g)).toHaveLength(1);
    // SKILL.md 是正文本身，不在清单里
    expect(header).not.toContain('SKILL.md（');
  });

  it('loadResource 读取附加资源文件（Layer 3）', () => {
    const skillDir = path.join(tmpDir, 'res-skill');
    fs.mkdirSync(skillDir);
    fs.writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      '---\nname: res-skill\ndescription: 带资源\n---\n正文',
    );
    // 附加资源文件
    fs.mkdirSync(path.join(skillDir, 'refs'));
    fs.writeFileSync(path.join(skillDir, 'refs', 'checklist.md'), '# 检查清单\n- 项A');

    const registry = new SkillRegistry();
    registry.register(skillDir);

    const res = registry.loadResource('res-skill', 'refs/checklist.md');
    expect(res).toContain('检查清单');
    expect(res).toContain('项A');
  });

  // 2026-12-22 §6.6：readResource 的 path 是目录时返回一层清单——与 loadSkill 头部同一种条目写法
  it('loadResource 列目录：path 是目录 / 以 / 结尾 / 为空 → 该目录的一层清单（目录带递归文件数、文件带字节数）', () => {
    const skillDir = path.join(tmpDir, 'dir-skill');
    const skillMd = '---\nname: dir-skill\ndescription: 带目录\n---\n正文';
    fs.mkdirSync(path.join(skillDir, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(skillDir, 'refs'));
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), skillMd);
    fs.writeFileSync(path.join(skillDir, 'scripts', 'run.py'), 'print(1)\n');
    fs.writeFileSync(path.join(skillDir, 'refs', 'checklist.md'), '# 检查清单\n');

    const registry = new SkillRegistry();
    registry.register(skillDir);

    expect(registry.loadResource('dir-skill', 'refs')).toBe('checklist.md（15）');
    expect(registry.loadResource('dir-skill', 'scripts/')).toBe('run.py（9）');
    // 技能根目录：目录在前，SKILL.md 是目录里真实存在的文件
    expect(registry.loadResource('dir-skill', '')).toBe(
      `refs/（1）\nscripts/（1）\nSKILL.md（${Buffer.byteLength(skillMd)}）`,
    );
  });

  it('loadResource 对二进制返回提示：只有大小与绝对路径，不含文件内容', () => {
    const skillDir = path.join(tmpDir, 'bin-skill');
    fs.mkdirSync(path.join(skillDir, 'assets'), { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      '---\nname: bin-skill\ndescription: 带二进制\n---\n正文',
    );
    // PNG 签名 + IHDR 块头（长度字段里就有 NUL）
    const png = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]),
      Buffer.from('IHDRBINARY-MARKER'),
    ]);
    fs.writeFileSync(path.join(skillDir, 'assets', 'logo.png'), png);

    const registry = new SkillRegistry();
    registry.register(skillDir);

    const res = registry.loadResource('bin-skill', 'assets/logo.png');
    expect(res).toBe(
      `[二进制文件] assets/logo.png（${png.length} 字节）——未读取内容；用 bash 处理，绝对路径：${path.join(skillDir, 'assets', 'logo.png')}`,
    );
    expect(res).not.toContain('BINARY-MARKER');
  });

  it('register 目录缺 SKILL.md 抛错', () => {
    const emptyDir = path.join(tmpDir, 'empty-skill');
    fs.mkdirSync(emptyDir);
    const registry = new SkillRegistry();
    expect(() => registry.register(emptyDir)).toThrow('SKILL.md 不存在');
  });

  it('loadFull 不存在的 skill 抛错', () => {
    const registry = new SkillRegistry();
    expect(() => registry.loadFull('nope')).toThrow('不存在');
  });

  it('loadResource 不存在的 skill 抛错', () => {
    const registry = new SkillRegistry();
    expect(() => registry.loadResource('nope', 'x.md')).toThrow('不存在');
  });

  it('loadResource 拒绝路径穿越（../ 与绝对路径）', () => {
    const skillDir = path.join(tmpDir, 'safe-skill');
    fs.mkdirSync(skillDir);
    fs.writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      '---\nname: safe-skill\ndescription: 沙箱测试\n---\n正文',
    );
    // 在 cachePath 之外放一个诱饵文件，验证穿越无法读取它
    const secretDir = path.join(tmpDir, 'secret');
    fs.mkdirSync(secretDir);
    fs.writeFileSync(path.join(secretDir, 'passwd'), 'root:x:0:0');

    const registry = new SkillRegistry();
    registry.register(skillDir);

    // ../ 穿越到 cachePath 之外
    expect(() => registry.loadResource('safe-skill', '../secret/passwd')).toThrow('越界');
    // 绝对路径（指向 cachePath 之外）
    expect(() => registry.loadResource('safe-skill', path.join(secretDir, 'passwd'))).toThrow(
      '越界',
    );
    // 目录形态的穿越同样拒绝：不列目录（2026-12-22 §6.6 列目录分支之前先过越界校验）
    expect(() => registry.loadResource('safe-skill', '../secret/')).toThrow('越界');
    expect(() => registry.loadResource('safe-skill', secretDir)).toThrow('越界');
  });

  it('getIndex 空注册表返回空字符串', () => {
    const registry = new SkillRegistry();
    expect(registry.getIndex()).toBe('');
  });
});
