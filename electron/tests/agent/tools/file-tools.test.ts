// electron/tests/agent/tools/file-tools.test.ts
//
// file-tools 单元测试：用真实 tmp 目录 + 真实 WorkspaceFS，覆盖
//   1. read_file 能读到写入的内容
//   2. write_file 能写入并能读回
//   3. list_files 返回格式化列表（含 📁/📄 标记和目录尾斜杠）
//   4. path traversal 被 WorkspaceFS 拒绝（执行器抛错）
//   5. 未知工具抛错
//   6. 缺失参数抛错
//   7. getFileToolDefs 返回三个工具且 schema 合法

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { WorkspaceFS } from '../../../src/main/files/workspace-fs';
import {
  getFileToolDefs,
  executeFileTool,
} from '../../../src/main/agent/tools/file-tools';
import {
  getVirtualToolDefs,
  getDispatchToolDefs,
} from '../../../src/main/agent/builtin-tools';
import { SkillRegistry } from '../../../src/main/skill/registry';
import {
  __setPermissionRequesterForTest,
  __resetPermissionBridgeForTest,
} from '../../../src/main/agent/tools/permission-bridge';
import type { ToolContext } from '../../../src/main/agent/tools/types';

const tmpRoot = path.join(os.tmpdir(), `ap-file-tools-test-${Date.now()}`);
const tmpDir = path.join(tmpRoot, 'workspace');
let wsFs: WorkspaceFS;
// v2.3：executeFileTool 第三参从 wsFs 改为 ToolContext。
// 此处刻意不注入 readTracker——保持「未注入即不守门」的向后兼容语义，
// Read-before-Edit 守门行为由 file-tools-read-gate.test.ts 专门覆盖。
let ctx: ToolContext;

beforeEach(() => {
  fs.mkdirSync(tmpDir, { recursive: true });
  wsFs = new WorkspaceFS(tmpDir);
  ctx = {
    wsFs,
    workspaceId: 'test-ws',
    workspaceDir: tmpDir,
    skillRegistry: new SkillRegistry(),
    streamSessionId: 'test-ssn',
    roomId: '!test:room',
    sendStreamChunk: () => {},
    permissionConfig: { allowedTools: [], deniedTools: [] },
    creatorUserId: 'test-user',
  };
  // 权限闸边界：仅临时工作空间内的目标允许；越界目标拒绝（旧路径越界 → 拒绝文案用例）
  __setPermissionRequesterForTest(async (input) => {
    const root = fs.realpathSync(tmpDir);
    const inside = input.resource.targets.every(
      (t) => t.canonical === root || t.canonical.startsWith(root + path.sep),
    );
    if (!inside) return { kind: 'deny', reason: 'denied', message: '权限规则拒绝此请求' };
    return {
      kind: 'allow',
      scope: 'once',
      allows: input.resource.targets.map((t) => ({ path: t.canonical, match: t.match })),
    };
  });
});

afterEach(() => {
  __resetPermissionBridgeForTest();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('agent/tools/file-tools getFileToolDefs', () => {
  it('返回 8 个文件工具（read_file / write_file / list_files / edit_file / mkdir / rm / mv / exists）', () => {
    const defs = getFileToolDefs();
    const names = defs.map((d) => d.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'read_file',
        'write_file',
        'list_files',
        'edit_file',
        'mkdir',
        'rm',
        'mv',
        'exists',
      ]),
    );
    expect(defs.length).toBe(8);
  });

  it('每个工具有 name / description / inputSchema', () => {
    for (const def of getFileToolDefs()) {
      expect(typeof def.name).toBe('string');
      expect(def.name.length).toBeGreaterThan(0);
      expect(typeof def.description).toBe('string');
      expect(def.inputSchema.type).toBe('object');
    }
  });
});

describe('agent/tools/file-tools read_file', () => {
  it('读取已存在的文件内容', async () => {
    await wsFs.writeFile('hello.txt', '你好世界');
    const result = await executeFileTool('read_file', { path: 'hello.txt' }, ctx);
    expect(result).toBe('你好世界');
  });

  it('缺失 path 参数抛错', async () => {
    await expect(executeFileTool('read_file', {}, ctx)).rejects.toThrow('path');
  });

  // v1.5.6 分页测试
  it('offset+limit 分页读取小段', async () => {
    const lines = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`);
    await wsFs.writeFile('big.txt', lines.join('\n'));
    const result = await executeFileTool(
      'read_file',
      { path: 'big.txt', offset: 10, limit: 5 },
      ctx,
    );
    expect(result).toContain('line 10');
    expect(result).toContain('line 14');
    expect(result).not.toContain('line 15');
    expect(result).toMatch(/offset=15/); // 尾部提示下一段 offset
  });

  it('默认 limit=2000，大文件分页提示', async () => {
    const lines = Array.from({ length: 3000 }, (_, i) => `l${i + 1}`);
    await wsFs.writeFile('huge.txt', lines.join('\n'));
    const result = await executeFileTool('read_file', { path: 'huge.txt' }, ctx);
    expect(result).toContain('l1\n');
    expect(result).toContain('l2000');
    expect(result).not.toContain('l2001');
    expect(result).toMatch(/共 3000 行.*offset=2001/);
  });

  it('offset 超出文件总行数返回空提示', async () => {
    await wsFs.writeFile('small.txt', 'only one line');
    const result = await executeFileTool(
      'read_file',
      { path: 'small.txt', offset: 100 },
      ctx,
    );
    expect(result).toMatch(/共 1 行.*offset=100 超出范围/);
  });

  it('读到末尾显示文件末尾标记', async () => {
    const lines = Array.from({ length: 50 }, (_, i) => `x${i + 1}`);
    await wsFs.writeFile('med.txt', lines.join('\n'));
    const result = await executeFileTool(
      'read_file',
      { path: 'med.txt', offset: 40, limit: 20 },
      ctx,
    );
    expect(result).toContain('x40');
    expect(result).toContain('x50');
    expect(result).toMatch(/文件末尾.*共 50 行/);
  });

  it('limit 上限保护（防 LLM 误传巨大 limit）', async () => {
    const lines = Array.from({ length: 100 }, (_, i) => `y${i + 1}`);
    await wsFs.writeFile('cap.txt', lines.join('\n'));
    // 即使 limit=99999，实际最多返回 5000 行（这里文件只有 100，返回全部 + 末尾标记）
    const result = await executeFileTool(
      'read_file',
      { path: 'cap.txt', limit: 99999 },
      ctx,
    );
    expect(result).toContain('y1');
    expect(result).toContain('y100');
  });

  it('完整读小文件无分页提示（向后兼容）', async () => {
    await wsFs.writeFile('tiny.txt', 'short\nfile');
    const result = await executeFileTool('read_file', { path: 'tiny.txt' }, ctx);
    expect(result).toBe('short\nfile');
  });
});

describe('agent/tools/file-tools write_file', () => {
  it('写入文件后能读回', async () => {
    const result = await executeFileTool(
      'write_file',
      { path: 'out.txt', content: '写入测试' },
      ctx,
    );
    expect(result).toBe('文件已写入: out.txt');
    const readBack = await executeFileTool('read_file', { path: 'out.txt' }, ctx);
    expect(readBack).toBe('写入测试');
  });

  it('能创建子目录并写入（writeFile 自动 mkdir）', async () => {
    await executeFileTool(
      'write_file',
      { path: 'sub/deep/file.txt', content: '嵌套' },
      ctx,
    );
    const readBack = await executeFileTool('read_file', { path: 'sub/deep/file.txt' }, ctx);
    expect(readBack).toBe('嵌套');
  });

  it('缺失 content 参数抛错', async () => {
    await expect(
      executeFileTool('write_file', { path: 'x.txt' }, ctx),
    ).rejects.toThrow('content');
  });
});

describe('agent/tools/file-tools list_files', () => {
  it('返回格式化的目录列表', async () => {
    await wsFs.writeFile('a.txt', 'a');
    await wsFs.writeFile('b.md', 'b');
    fs.mkdirSync(path.join(wsFs['rootDir'], 'subdir'), { recursive: true });

    const result = await executeFileTool('list_files', { path: '.' }, ctx);
    const lines = result.split('\n');
    expect(lines).toContain('📄 a.txt');
    expect(lines).toContain('📄 b.md');
    expect(lines).toContain('📁 subdir/');
  });

  it('未传 path 时默认列 workspace 根目录', async () => {
    await wsFs.writeFile('root.txt', 'x');
    const result = await executeFileTool('list_files', {}, ctx);
    expect(result).toContain('root.txt');
  });

  it('空目录返回提示文本', async () => {
    const result = await executeFileTool('list_files', { path: '.' }, ctx);
    expect(result).toBe('(空目录)');
  });
});

describe('agent/tools/file-tools 安全与错误', () => {
  it('path traversal 被 WorkspaceFS 拒绝（read_file）', async () => {
    await expect(
      executeFileTool('read_file', { path: '../../../etc/passwd' }, ctx),
    ).rejects.toThrow();
  });

  it('path traversal → 硬门控拒绝文案（write_file，spec §7）', async () => {
    // spec hard-gate §7：非 fork 环境越界返回拒绝文案（等待短路 denied），不再抛错
    const r = await executeFileTool('write_file', { path: '../../evil.txt', content: 'x' }, ctx);
    expect(r).toContain('用户已拒绝授权');
    // 副作用未发生：越界目标不落盘
    expect(fs.existsSync(path.normalize(path.join(tmpDir, '../../evil.txt')))).toBe(false);
  });

  it('.git 非受保护内部操作被拒绝（权限闸预拒文案，不调桥）', async () => {
    const r = await executeFileTool('write_file', { path: '.git/config', content: 'evil' }, ctx);
    expect(r).toContain('禁止操作 .git 目录');
    expect(fs.existsSync(path.join(tmpDir, '.git', 'config'))).toBe(false);
  });

  it('未知工具抛错', async () => {
    await expect(
      executeFileTool('not_a_tool', { path: 'x' }, ctx),
    ).rejects.toThrow('未知工具');
  });
});

describe('edit_file', () => {
  it('唯一匹配成功', async () => {
    await wsFs.writeFile('foo.txt', 'line1\nTARGET\nline3');
    const result = await executeFileTool('edit_file',
      { path: 'foo.txt', oldString: 'TARGET', newString: 'REPLACED' }, ctx);
    expect(result).toContain('已编辑');
    expect((await wsFs.readFile('foo.txt')).toString('utf-8')).toBe('line1\nREPLACED\nline3');
  });

  it('多重匹配抛错', async () => {
    await wsFs.writeFile('foo.txt', 'DUP\nDUP\nDUP');
    await expect(executeFileTool('edit_file',
      { path: 'foo.txt', oldString: 'DUP', newString: 'X' }, ctx)).rejects.toThrow(/not_unique|出现 3 次/);
  });

  it('未找到时回写文件头', async () => {
    await wsFs.writeFile('foo.txt', 'hello world'.repeat(100));
    await expect(executeFileTool('edit_file',
      { path: 'foo.txt', oldString: 'NOT_FOUND', newString: 'X' }, ctx))
      .rejects.toThrow(/未在文件中找到/);
  });

  it('oldString=newString 拒绝', async () => {
    await wsFs.writeFile('foo.txt', 'hello');
    await expect(executeFileTool('edit_file',
      { path: 'foo.txt', oldString: 'hello', newString: 'hello' }, ctx)).rejects.toThrow(/相同/);
  });

  it('文件不存在抛错', async () => {
    await expect(executeFileTool('edit_file',
      { path: 'no.txt', oldString: 'a', newString: 'b' }, ctx)).rejects.toThrow(/文件不存在/);
  });

  it('路径越界 → 权限闸拒绝文案（控制器先于 gate：文件须存在，越界现有文件进门控被拒）', async () => {
    const outsideFile = path.join(tmpRoot, 'outside-edit.txt');
    fs.writeFileSync(outsideFile, 'a');
    const r = await executeFileTool('edit_file',
      { path: '../outside-edit.txt', oldString: 'a', newString: 'b' }, ctx);
    expect(r).toContain('用户已拒绝授权');
    expect(fs.readFileSync(outsideFile, 'utf8')).toBe('a');
  });

  it('oldString === newString / 文件不存在：纯校验错误在 gate 之前抛错，不请求审批', async () => {
    const calls: unknown[] = [];
    __setPermissionRequesterForTest(async (input) => {
      calls.push(input);
      return { kind: 'allow', scope: 'once', allows: [] };
    });
    fs.writeFileSync(path.join(tmpDir, 'same.txt'), 'hello');
    await expect(executeFileTool('edit_file', { path: 'same.txt', oldString: 'hello', newString: 'hello' }, ctx))
      .rejects.toThrow(/相同/);
    await expect(executeFileTool('edit_file', { path: 'missing.txt', oldString: 'a', newString: 'b' }, ctx))
      .rejects.toThrow(/文件不存在/);
    expect(calls).toHaveLength(0);
  });
});

describe('mkdir', () => {
  it('创建目录', async () => {
    const result = await executeFileTool('mkdir', { path: 'newdir' }, ctx);
    expect(result).toContain('已创建');
    expect(fs.existsSync(path.join(tmpDir, 'newdir'))).toBe(true);
  });

  it('递归创建嵌套', async () => {
    await executeFileTool('mkdir', { path: 'a/b/c' }, ctx);
    expect(fs.existsSync(path.join(tmpDir, 'a/b/c'))).toBe(true);
  });
});

describe('rm', () => {
  it('删除文件', async () => {
    await wsFs.writeFile('trash.txt', 'x');
    await executeFileTool('rm', { path: 'trash.txt' }, ctx);
    expect(fs.existsSync(path.join(tmpDir, 'trash.txt'))).toBe(false);
  });

  it('不存在的路径抛错', async () => {
    await expect(executeFileTool('rm', { path: 'no.txt' }, ctx)).rejects.toThrow();
  });
});

describe('mv', () => {
  it('移动文件', async () => {
    await wsFs.writeFile('a.txt', 'content');
    await executeFileTool('mv', { src: 'a.txt', dst: 'b.txt' }, ctx);
    expect(fs.existsSync(path.join(tmpDir, 'a.txt'))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, 'b.txt'))).toBe(true);
  });
});

describe('exists', () => {
  it('存在返回 "存在"', async () => {
    await wsFs.writeFile('here.txt', 'x');
    expect(await executeFileTool('exists', { path: 'here.txt' }, ctx)).toBe('存在');
  });

  it('不存在返回 "不存在"', async () => {
    expect(await executeFileTool('exists', { path: 'no.txt' }, ctx)).toBe('不存在');
  });
});

const skillTmp = path.join(os.tmpdir(), `ap-builtin-skill-${Date.now()}`);

describe('agent/builtin-tools getVirtualToolDefs（skill 渐进式披露）', () => {
  beforeEach(() => {
    fs.mkdirSync(skillTmp, { recursive: true });
  });
  afterEach(() => {
    fs.rmSync(skillTmp, { recursive: true, force: true });
  });

  it('空注册表返回 []（避免向 LLM 暴露必然失败的虚拟工具）', () => {
    const registry = new SkillRegistry();
    expect(getVirtualToolDefs(registry)).toEqual([]);
  });

  it('注册了 skill 时返回 loadSkill + readResource 两个工具', () => {
    const skillDir = path.join(skillTmp, 'demo-skill');
    fs.mkdirSync(skillDir);
    fs.writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      '---\nname: demo-skill\ndescription: 演示\n---\n正文',
    );
    const registry = new SkillRegistry();
    registry.register(skillDir);

    const defs = getVirtualToolDefs(registry);
    const names = defs.map((d) => d.name);
    expect(names).toEqual(['loadSkill', 'readResource']);
  });

  it('每个虚拟工具有合法的 schema 与必填字段', () => {
    const skillDir = path.join(skillTmp, 's2');
    fs.mkdirSync(skillDir);
    fs.writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      '---\nname: s2\ndescription: x\n---\n正文',
    );
    const registry = new SkillRegistry();
    registry.register(skillDir);

    const defs = getVirtualToolDefs(registry);
    const loadSkill = defs.find((d) => d.name === 'loadSkill')!;
    expect(loadSkill.inputSchema.properties).toHaveProperty('name');
    expect(loadSkill.inputSchema.required).toEqual(['name']);

    const readResource = defs.find((d) => d.name === 'readResource')!;
    expect(readResource.inputSchema.required).toEqual(['skill', 'path']);
  });

  // 2026-12-22 §6.6：loadSkill 的返回内容开头带技能目录与附带文件清单（SkillRegistry.loadFull）——
  // 说明里要告诉模型，否则它不知道目录信息在返回内容的哪里
  it('loadSkill 的说明写明返回内容开头给出技能目录的绝对路径与附带文件清单', () => {
    const skillDir = path.join(skillTmp, 's3');
    fs.mkdirSync(skillDir);
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: s3\ndescription: x\n---\n正文');
    const registry = new SkillRegistry();
    registry.register(skillDir);

    const loadSkill = getVirtualToolDefs(registry).find((d) => d.name === 'loadSkill')!;
    expect(loadSkill.description).toContain('返回内容开头给出技能目录的绝对路径与附带文件清单');
  });

  // 2026-12-22 §6.6：readResource 能列目录、二进制只报大小与路径——说明逐字锁，模型据此决定怎么用
  it('readResource 的说明逐字：path 是目录时返回一层清单，二进制只返回大小与绝对路径', () => {
    const skillDir = path.join(skillTmp, 's4');
    fs.mkdirSync(skillDir);
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: s4\ndescription: x\n---\n正文');
    const registry = new SkillRegistry();
    registry.register(skillDir);

    const readResource = getVirtualToolDefs(registry).find((d) => d.name === 'readResource')!;
    expect(readResource.description).toBe(
      '读取技能自带的资源文件。path 是相对技能目录的路径；path 是目录时返回该目录的一层清单。二进制文件只返回大小与绝对路径。',
    );
  });
});

describe('agent/builtin-tools getDispatchToolDefs（主→子调度工具）', () => {
  it('为每个 sub agent 生成一个 dispatch:<slug> 工具', () => {
    const subs = [
      { slug: 'coder', assignmentId: 'inst-coder', description: '写代码' },
      { slug: 'reviewer', assignmentId: 'inst-reviewer', description: '代码审查' },
    ];
    const defs = getDispatchToolDefs(subs);
    expect(defs.map((d) => d.name)).toEqual(['dispatch:coder', 'dispatch:reviewer']);
    // Task 8（2026-11-26 §6.10）：描述 = 子 agent 描述 + 不等待口径（原文精确锁）
    expect(defs[0]!.description).toBe(
      '写代码。派出后立即返回，结果到达后系统会自动通知你。',
    );
    expect(defs[0]!.inputSchema.required).toEqual(['task']);
  });

  it('sub 描述为空时回退到通用描述（不等待口径句同样追加）', () => {
    const defs = getDispatchToolDefs([
      { slug: 'worker', assignmentId: 'inst-worker', description: '' },
    ]);
    expect(defs[0]!.description).toBe(
      '调度子 agent: worker。派出后立即返回，结果到达后系统会自动通知你。',
    );
  });

  it('空 sub 列表返回 []', () => {
    expect(getDispatchToolDefs([])).toEqual([]);
  });
});
