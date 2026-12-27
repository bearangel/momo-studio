// electron/tests/agent/tools/write-grant-file-tools.test.ts
// 文件写工具 × 统一权限闸（设计 2026-12-26 §11）：真实 WorkspaceFS + 真实 FileTools /
// ApplyPatchTools / OfficeTools，只替换子进程权限桥边界（permission-bridge 测试钩子）。
// 覆盖 write_file / edit_file / mkdir / rm / mv / apply_patch / office_copy 各自请求的
// targets 与 diff 策略、受保护 / 硬边界 / 普通越界与多目标一次请求。
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FileTools } from '../../../src/main/agent/tools/file-tools';
import { ApplyPatchTools } from '../../../src/main/agent/tools/apply-patch-tools';
import { OfficeTools } from '../../../src/main/agent/tools/office-tools';
import { WorkspaceFS } from '../../../src/main/files/workspace-fs';
import {
  __setPermissionRequesterForTest,
  __resetPermissionBridgeForTest,
} from '../../../src/main/agent/tools/permission-bridge';
import { canonicalPath } from '../../../src/main/sandbox/permissions/canonical-path';
import { buildPatchDiff, buildEditFileDiff } from '../../../src/main/agent/tools/permission-gate';
import {
  HARD_CREDENTIAL_HINT,
  HARD_PROJECT_RULES_HINT,
} from '../../../src/main/agent/tools/sandbox-write-hint';
import type { PermissionChildRequest, PermissionDecision } from '../../../src/main/sandbox/permissions/protocol';
import type { ToolContext } from '../../../src/main/agent/tools/types';

let savedEnv: NodeJS.ProcessEnv;
let root: string;
let home: string;
let workspace: string;
let outside: string;
let wsFs: WorkspaceFS;
let ctx: ToolContext;
let requests: PermissionChildRequest[];
let handler: (input: PermissionChildRequest) => Promise<PermissionDecision>;
let fileTools: FileTools;
let patchTools: ApplyPatchTools;
let officeTools: OfficeTools;

const allowAll = async (input: PermissionChildRequest): Promise<PermissionDecision> => ({
  kind: 'allow',
  scope: 'once',
  allows: input.resource.targets.map((t) => ({ path: t.canonical, match: t.match })),
});
const deny = async (): Promise<PermissionDecision> => ({
  kind: 'deny',
  reason: 'denied',
  message: '权限规则拒绝此请求',
});

function restoreEnv(): void {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('GIT_') || key === 'HOME' || key === 'XDG_CONFIG_HOME') delete process.env[key];
  }
  for (const [key, value] of Object.entries(savedEnv)) {
    if ((key.startsWith('GIT_') || key === 'HOME' || key === 'XDG_CONFIG_HOME') && value !== undefined) {
      process.env[key] = value;
    }
  }
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wgf-gate-')));
  home = path.join(root, 'home');
  workspace = path.join(root, 'workspace');
  outside = path.join(root, 'outside');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  savedEnv = { ...process.env };
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('GIT_') || key === 'HOME' || key === 'XDG_CONFIG_HOME') delete process.env[key];
  }
  process.env.HOME = home;
  process.env.XDG_CONFIG_HOME = path.join(home, 'xdg');
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  process.env.GIT_CONFIG_GLOBAL = path.join(home, 'gitconfig');
  process.env.GIT_CONFIG_SYSTEM = path.join(home, 'system-config');
  process.env.GIT_TEMPLATE_DIR = path.join(home, 'template');
  fs.mkdirSync(process.env.GIT_TEMPLATE_DIR, { recursive: true });
  wsFs = new WorkspaceFS(workspace);
  ctx = {
    wsFs,
    workspaceId: 'ws-f',
    workspaceDir: workspace,
    streamSessionId: 'ss-f',
    roomId: 'room-f',
  } as unknown as ToolContext;
  requests = [];
  handler = allowAll;
  __setPermissionRequesterForTest(async (input) => {
    requests.push(input);
    return handler(input);
  });
  fileTools = new FileTools();
  patchTools = new ApplyPatchTools();
  officeTools = new OfficeTools();
});

afterEach(() => {
  __resetPermissionBridgeForTest();
  restoreEnv();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('write_file × 权限闸', () => {
  it('新建文件：targets 为 canonical exact，diff 为纯 + 段；allow 后落盘', async () => {
    const r = await fileTools.execute('write_file', { path: 'new.txt', content: 'hello\n' }, ctx);
    expect(r).toBe('文件已写入: new.txt');
    expect(fs.readFileSync(path.join(workspace, 'new.txt'), 'utf8')).toBe('hello\n');
    expect(requests).toHaveLength(1);
    const req = requests[0]!;
    expect(req.toolName).toBe('write_file');
    expect(req.resource.kind).toBe('file_write');
    expect(req.resource.targets).toEqual([
      { display: canonicalPath(path.join(workspace, 'new.txt')), canonical: canonicalPath(path.join(workspace, 'new.txt')), match: 'exact' },
    ]);
    expect(req.resource.diff).toEqual({ text: expect.stringContaining('+hello'), truncated: false });
  });

  it('deny：返回统一文案字符串、不落盘', async () => {
    handler = deny;
    const r = await fileTools.execute('write_file', { path: 'blocked.txt', content: 'x' }, ctx);
    expect(typeof r).toBe('string');
    expect(r).toContain('用户已拒绝授权');
    expect(fs.existsSync(path.join(workspace, 'blocked.txt'))).toBe(false);
  });

  it('受保护 ~/.zshrc：allow 后可写；deny 不写', async () => {
    const target = path.join(home, '.zshrc');
    handler = allowAll;
    const r = await fileTools.execute('write_file', { path: target, content: 'export A=1\n' }, ctx);
    expect(r).toBe(`文件已写入: ${target}`);
    expect(fs.readFileSync(target, 'utf8')).toBe('export A=1\n');
    expect(requests[0]!.resource.targets).toEqual([
      { display: canonicalPath(target), canonical: canonicalPath(target), match: 'exact' },
    ]);

    requests.length = 0;
    handler = deny;
    await fs.rmSync(target);
    const r2 = await fileTools.execute('write_file', { path: target, content: 'evil' }, ctx);
    expect(r2).toContain('用户已拒绝授权');
    expect(fs.existsSync(target)).toBe(false);
  });

  it('普通越界目录（extra 根 = outside）：allow 后写入成功', async () => {
    const target = path.join(outside, 'out.txt');
    handler = allowAll;
    const r = await fileTools.execute('write_file', { path: target, content: 'hi' }, ctx);
    expect(r).toBe(`文件已写入: ${target}`);
    expect(fs.readFileSync(target, 'utf8')).toBe('hi');
    expect(requests[0]!.resource.targets).toEqual([
      { display: canonicalPath(outside), canonical: canonicalPath(outside), match: 'subtree' },
    ]);
  });

  it('悬空符号链接指向受保护位置：gate 请求条目目标；allow 后写入跟随链接成功；deny 不写', async () => {
    if (process.platform === 'win32') return;
    const target = path.join(home, '.zlogout');
    const link = path.join(workspace, 'alias-logout');
    fs.symlinkSync(target, link);
    try {
      handler = deny;
      const r0 = await fileTools.execute('write_file', { path: 'alias-logout', content: 'evil' }, ctx);
      expect(r0).toContain('用户已拒绝授权');
      expect(fs.existsSync(target)).toBe(false);
      expect(requests[0]!.resource.targets).toEqual([
        { display: canonicalPath(target), canonical: canonicalPath(target), match: 'exact' },
      ]);

      requests.length = 0;
      handler = allowAll;
      const r1 = await fileTools.execute('write_file', { path: 'alias-logout', content: 'ok' }, ctx);
      expect(r1).toBe('文件已写入: alias-logout');
      expect(fs.readFileSync(target, 'utf8')).toBe('ok');
    } finally {
      fs.rmSync(link, { force: true });
    }
  });
});

describe('edit_file × 权限闸', () => {
  it('请求 targets exact + diff（替换片段）；allow 后编辑成功', async () => {
    const abs = path.join(workspace, 'a.ts');
    fs.writeFileSync(abs, 'const x = 1;\n');
    const r = await fileTools.execute(
      'edit_file',
      { path: 'a.ts', oldString: 'const x = 1;', newString: 'const x = 2;' },
      ctx,
    );
    expect(r).toContain('已编辑');
    expect(fs.readFileSync(abs, 'utf8')).toBe('const x = 2;\n');
    expect(requests).toHaveLength(1);
    const req = requests[0]!;
    expect(req.toolName).toBe('edit_file');
    expect(req.resource.targets).toEqual([
      { display: canonicalPath(abs), canonical: canonicalPath(abs), match: 'exact' },
    ]);
    expect(req.resource.diff).toEqual(
      buildEditFileDiff('const x = 1;\n', 'const x = 1;', 'const x = 2;'),
    );
  });

  it('oldString 不存在：diff 为 undefined（buildEditFileDiff null 省略），allow 后原体抛未找到错误', async () => {
    const abs = path.join(workspace, 'b.ts');
    fs.writeFileSync(abs, 'hello\n');
    await expect(
      fileTools.execute('edit_file', { path: 'b.ts', oldString: 'missing', newString: 'x' }, ctx),
    ).rejects.toThrow(/未在文件中找到|not_found/);
    expect(requests[0]!.resource.diff).toBeUndefined();
  });
});

describe('mkdir / rm / mv × 权限闸', () => {
  it('mkdir：请求单目标 exact，无 diff；allow 后创建', async () => {
    const r = await fileTools.execute('mkdir', { path: 'newdir' }, ctx);
    expect(r).toBe('目录已创建: newdir');
    expect(fs.existsSync(path.join(workspace, 'newdir'))).toBe(true);
    const req = requests[0]!;
    expect(req.toolName).toBe('mkdir');
    expect(req.resource.targets).toEqual([
      { display: canonicalPath(path.join(workspace, 'newdir')), canonical: canonicalPath(path.join(workspace, 'newdir')), match: 'exact' },
    ]);
    expect(req.resource.diff).toBeUndefined();
  });

  it('mkdir 越界 denied：拒绝文案 + 目录未建', async () => {
    handler = deny;
    const target = path.join(outside, 'newdir');
    const r = await fileTools.execute('mkdir', { path: target }, ctx);
    expect(r).toContain('用户已拒绝授权');
    expect(fs.existsSync(target)).toBe(false);
  });

  it('rm：请求目标 exact、不带 diff；allow 后删除', async () => {
    const abs = path.join(workspace, 'trash.txt');
    fs.writeFileSync(abs, 'x');
    const r = await fileTools.execute('rm', { path: 'trash.txt' }, ctx);
    expect(r).toBe('已删除: trash.txt');
    expect(fs.existsSync(abs)).toBe(false);
    const req = requests[0]!;
    expect(req.toolName).toBe('rm');
    expect(req.resource.targets).toEqual([
      { display: canonicalPath(abs), canonical: canonicalPath(abs), match: 'exact' },
    ]);
    expect(req.resource.diff).toBeUndefined();
  });

  it('rm 受保护目标：deny 返回文案、文件原样', async () => {
    handler = deny;
    const rc = path.join(home, '.zshrc');
    fs.writeFileSync(rc, 'orig\n');
    const r = await fileTools.execute('rm', { path: rc }, ctx);
    expect(r).toContain('用户已拒绝授权');
    expect(fs.readFileSync(rc, 'utf8')).toBe('orig\n');
    expect(requests[0]!.resource.targets).toEqual([
      { display: canonicalPath(rc), canonical: canonicalPath(rc), match: 'exact' },
    ]);
  });

  it('mv：targets 为 [src, dst] 两个 exact、不带 diff；allow 后移动成功', async () => {
    const src = path.join(workspace, 'a.txt');
    const dst = path.join(workspace, 'b.txt');
    fs.writeFileSync(src, 'payload');
    const r = await fileTools.execute('mv', { src: 'a.txt', dst: 'b.txt' }, ctx);
    expect(r).toBe('已移动: a.txt → b.txt');
    expect(fs.existsSync(src)).toBe(false);
    expect(fs.readFileSync(dst, 'utf8')).toBe('payload');
    expect(requests).toHaveLength(1);
    const req = requests[0]!;
    expect(req.toolName).toBe('mv');
    expect(req.resource.targets).toEqual([
      { display: canonicalPath(src), canonical: canonicalPath(src), match: 'exact' },
      { display: canonicalPath(dst), canonical: canonicalPath(dst), match: 'exact' },
    ]);
    expect(req.resource.diff).toBeUndefined();
  });

  it('mv 源越界、dst 工作空间内：一次请求两个目标；allow 后移动成功', async () => {
    const src = path.join(outside, 'mv-me.txt');
    fs.writeFileSync(src, 'payload');
    const dst = path.join(workspace, 'moved.txt');
    const r = await fileTools.execute('mv', { src, dst }, ctx);
    expect(r).toBe(`已移动: ${src} → ${dst}`);
    expect(fs.readFileSync(dst, 'utf8')).toBe('payload');
    expect(requests).toHaveLength(1);
    expect(requests[0]!.resource.targets).toEqual([
      { display: canonicalPath(outside), canonical: canonicalPath(outside), match: 'subtree' },
      { display: canonicalPath(dst), canonical: canonicalPath(dst), match: 'exact' },
    ]);
  });
});

describe('apply_patch × 权限闸', () => {
  it('多文件 targets 去重保序、diff 为 patch 文本；allow 后原子落盘', async () => {
    const patch = `*** Add File: new.ts\n+line1\n+line2\n*** Update File: mid.ts\n@@ mid-old\n-mid-old\n+mid-new\n`;
    fs.writeFileSync(path.join(workspace, 'mid.ts'), 'mid-old\n');
    const r = await patchTools.execute('apply_patch', { patch }, ctx);
    expect(r).toContain('已应用');
    expect(fs.readFileSync(path.join(workspace, 'new.ts'), 'utf8')).toBe('line1\nline2\n');
    expect(fs.readFileSync(path.join(workspace, 'mid.ts'), 'utf8')).toBe('mid-new\n');
    expect(requests).toHaveLength(1);
    const req = requests[0]!;
    expect(req.toolName).toBe('apply_patch');
    expect(req.resource.targets).toEqual([
      { display: canonicalPath(path.join(workspace, 'new.ts')), canonical: canonicalPath(path.join(workspace, 'new.ts')), match: 'exact' },
      { display: canonicalPath(path.join(workspace, 'mid.ts')), canonical: canonicalPath(path.join(workspace, 'mid.ts')), match: 'exact' },
    ]);
    expect(req.resource.diff).toEqual(buildPatchDiff(patch));
  });

  it('patch 目标越界（../）→ deny 文案、不落盘', async () => {
    const patch = `*** Add File: ../escape.ts\n+x\n`;
    handler = deny;
    const r = await patchTools.execute('apply_patch', { patch }, ctx);
    expect(r).toContain('用户已拒绝授权');
    expect(fs.existsSync(path.normalize(path.join(workspace, '../escape.ts')))).toBe(false);
  });

  it('patch 硬边界目标整次拒绝、不调桥、无部分写', async () => {
    const patch = `*** Add File: ${path.join(workspace, '.momo', 'permissions.json')}\n+x\n*** Add File: ok.ts\n+y\n`;
    handler = allowAll;
    const r = await patchTools.execute('apply_patch', { patch }, ctx);
    expect(r).toBe(HARD_PROJECT_RULES_HINT);
    expect(requests).toHaveLength(0);
    expect(fs.existsSync(path.join(workspace, '.momo', 'permissions.json'))).toBe(false);
    expect(fs.existsSync(path.join(workspace, 'ok.ts'))).toBe(false);
  });
});

describe('office_copy × 权限闸', () => {
  it('只请求 to 目标（不请求源）、不带 diff；allow 后复制成功', async () => {
    fs.writeFileSync(path.join(workspace, 'src.xlsx'), 'fake-xlsx-bytes');
    const r = await officeTools.execute('office_copy', { from: 'src.xlsx', to: 'dst.xlsx' }, ctx);
    expect(r).toBe('已复制: src.xlsx → dst.xlsx');
    expect(fs.readFileSync(path.join(workspace, 'dst.xlsx'), 'utf8')).toBe('fake-xlsx-bytes');
    expect(requests).toHaveLength(1);
    const req = requests[0]!;
    expect(req.toolName).toBe('office_copy');
    expect(req.resource.kind).toBe('file_write');
    expect(req.resource.targets).toEqual([
      { display: canonicalPath(path.join(workspace, 'dst.xlsx')), canonical: canonicalPath(path.join(workspace, 'dst.xlsx')), match: 'exact' },
    ]);
    expect(req.resource.diff).toBeUndefined();
  });

  it('deny：返回文案不复制；受保护目标请求条目目标', async () => {
    fs.writeFileSync(path.join(workspace, 'src.xlsx'), 'fake-xlsx-bytes');
    handler = deny;
    const r0 = await officeTools.execute('office_copy', { from: 'src.xlsx', to: 'dst.xlsx' }, ctx);
    expect(r0).toContain('用户已拒绝授权');
    expect(fs.existsSync(path.join(workspace, 'dst.xlsx'))).toBe(false);

    const protectedTarget = path.join(home, '.config', 'fish', 'conf.d', 'evil.fish');
    fs.mkdirSync(path.dirname(protectedTarget), { recursive: true });
    const r1 = await officeTools.execute('office_copy', { from: 'src.xlsx', to: protectedTarget }, ctx);
    expect(r1).toContain('用户已拒绝授权');
    expect(fs.existsSync(protectedTarget)).toBe(false);
    const last = requests[requests.length - 1]!;
    expect(last.resource.targets).toEqual([
      {
        display: canonicalPath(path.dirname(protectedTarget)),
        canonical: canonicalPath(path.dirname(protectedTarget)),
        match: 'subtree',
      },
    ]);
  });

  it('office_copy 受保护目标经 gate allow 后写入成功', async () => {
    fs.writeFileSync(path.join(workspace, 'src.xlsx'), 'fake-xlsx-bytes');
    handler = allowAll;
    const protectedTarget = path.join(home, '.config', 'fish', 'conf.d', 'ok.fish');
    fs.mkdirSync(path.dirname(protectedTarget), { recursive: true });
    const r = await officeTools.execute('office_copy', { from: 'src.xlsx', to: protectedTarget }, ctx);
    expect(r).toBe(`已复制: src.xlsx → ${protectedTarget}`);
    expect(fs.readFileSync(protectedTarget, 'utf8')).toBe('fake-xlsx-bytes');
  });

  it('硬边界目标不调桥；源读硬边界（~/.ssh）被 WorkspaceFS 拒', async () => {
    fs.writeFileSync(path.join(workspace, 'src.xlsx'), 'fake-xlsx-bytes');
    handler = allowAll;
    const r = await officeTools.execute('office_copy', { from: 'src.xlsx', to: path.join(home, '.ssh', 'x') }, ctx);
    expect(r).toBe(HARD_CREDENTIAL_HINT);
    expect(requests).toHaveLength(0);
    await expect(officeTools.execute('office_copy', { from: path.join(home, '.ssh', 'x'), to: 'y.xlsx' }, ctx))
      .rejects.toThrow();
  });
});
