// electron/tests/agent/tools/permission-gate.test.ts
// 文件工具统一权限闸（设计 2026-12-26 §11 / §8.3）：canonical 目标、硬边界预检、
// .git 非受保护内部预拒、受保护配置与普通越界分档、一次桥请求多目标去重、
// 审批 diff 生成与截断、deny 文案，以及 write_file / apply_patch / office_copy 接线。
// 真实临时 HOME / 临时 Git 仓库 / 真实 WorkspaceFS；桥边界用 permission-bridge 测试钩子。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { WorkspaceFS, HardBoundaryError, ProtectedConfigWriteError } from '../../../src/main/files/workspace-fs';
import {
  ensureFilePermission,
  buildWriteFileDiff,
  buildEditFileDiff,
  buildPatchDiff,
  formatPermissionDenied,
  safeReadTextPreviewForDiff,
} from '../../../src/main/agent/tools/permission-gate';
import {
  __setPermissionRequesterForTest,
  __resetPermissionBridgeForTest,
} from '../../../src/main/agent/tools/permission-bridge';
import { FileTools } from '../../../src/main/agent/tools/file-tools';
import { ApplyPatchTools } from '../../../src/main/agent/tools/apply-patch-tools';
import { OfficeTools } from '../../../src/main/agent/tools/office-tools';
import { ReadTracker } from '../../../src/main/agent/tools/shared/read-tracker';
import { canonicalPath } from '../../../src/main/sandbox/permissions/canonical-path';
import {
  formatWriteDeniedResult,
  formatWriteTimeoutResult,
} from '../../../src/main/agent/tools/write-grant-wait';
import {
  HARD_CREDENTIAL_HINT,
  HARD_SYSTEM_HINT,
  HARD_PROJECT_RULES_HINT,
  HARD_GENERIC_HINT,
} from '../../../src/main/agent/tools/sandbox-write-hint';
import type { PermissionChildRequest, PermissionDecision } from '../../../src/main/sandbox/permissions/protocol';
import type { ToolContext } from '../../../src/main/agent/tools/types';

const { effectiveMock } = vi.hoisted(() => ({ effectiveMock: vi.fn() }));
vi.mock('../../../src/main/agent/tools/net-trust-bridge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/main/agent/tools/net-trust-bridge')>();
  return { ...actual, requestEffectiveNetwork: effectiveMock };
});

type Handler = (input: PermissionChildRequest) => Promise<PermissionDecision>;

let savedEnv: NodeJS.ProcessEnv;
let root: string;
let home: string;
let workspace: string;
let wsFs: WorkspaceFS;
let ctx: ToolContext;
let requests: PermissionChildRequest[];
let handler: Handler;

const allowAll: Handler = async (input) => ({
  kind: 'allow',
  scope: 'once',
  allows: input.resource.targets.map((t) => ({ path: t.canonical, match: t.match })),
});
const denyHandler = (reason: 'denied' | 'timeout' | 'readonly' | 'no-window' | 'runtime-exit' | 'error' = 'denied', message = '权限规则拒绝此请求'): Handler =>
  async () => ({ kind: 'deny', reason, message });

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
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'permission-gate-')));
  home = path.join(root, 'home');
  workspace = path.join(root, 'workspace');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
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
  execFileSync('git', ['-C', workspace, 'init'], { stdio: 'pipe' });
  wsFs = new WorkspaceFS(workspace);
  ctx = {
    wsFs,
    workspaceId: 'ws-gate',
    workspaceDir: workspace,
    streamSessionId: 'ss-gate',
    roomId: 'room-gate',
  } as unknown as ToolContext;
  requests = [];
  handler = allowAll;
  __setPermissionRequesterForTest(async (input) => {
    requests.push(input);
    return handler(input);
  });
  effectiveMock.mockReset();
  effectiveMock.mockRejectedValue(new Error('no bridge'));
});

afterEach(() => {
  __resetPermissionBridgeForTest();
  restoreEnv();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('ensureFilePermission × 受保护配置（可审批）', () => {
  it('~/.zshrc：桥请求一次，resource kind=file_write、target canonical + 原路径 display + exact、diff 原样；allow 后可写', async () => {
    const targetPath = path.join(home, '.zshrc');
    const diff = { text: '+echo hi', truncated: false };
    const result = await ensureFilePermission(ctx, {
      toolName: 'write_file',
      targets: [{ path: targetPath }],
      diff,
    });
    expect(result.allowed).toBe(true);
    if (result.allowed) expect(result.approvedCanonicals).toEqual([canonicalPath(targetPath)]);
    expect(requests).toHaveLength(1);
    const req = requests[0]!;
    expect(req.toolName).toBe('write_file');
    expect(req.streamSessionId).toBe('ss-gate');
    expect(req.workspaceId).toBe('ws-gate');
    expect(req.resource.kind).toBe('file_write');
    expect(req.resource.targets).toEqual([
      { display: targetPath, canonical: canonicalPath(targetPath), match: 'exact' },
    ]);
    expect(req.resource.diff).toEqual(diff);
    await expect(wsFs.writeFile(targetPath, 'echo hi')).resolves.toBeUndefined();
    expect(fs.readFileSync(targetPath, 'utf8')).toBe('echo hi');
    // 未给 allow 前写受保护路径抛 ProtectedConfigWriteError
    await expect(new WorkspaceFS(workspace).writeFile(targetPath, 'x')).rejects.toBeInstanceOf(ProtectedConfigWriteError);
  });

  it('deny：返回统一拒绝文案（不执行写入）', async () => {
    handler = denyHandler('denied');
    const targetPath = path.join(home, '.zshrc');
    const result = await ensureFilePermission(ctx, {
      toolName: 'write_file',
      targets: [{ path: targetPath }],
      diff: null,
    });
    expect(result).toEqual({
      allowed: false,
      message: formatWriteDeniedResult([canonicalPath(targetPath)]),
    });
    expect(fs.existsSync(targetPath)).toBe(false);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.resource.diff).toBeUndefined();
  });

  it('.git/hooks/pre-commit → target .git/hooks subtree；.git/config → exact；allow 后 WorkspaceFS 放行写入', async () => {
    const hookPath = path.join(workspace, '.git', 'hooks', 'pre-commit');
    const r1 = await ensureFilePermission(ctx, {
      toolName: 'write_file',
      targets: [{ path: hookPath }],
    });
    expect(r1.allowed).toBe(true);
    if (r1.allowed) expect(r1.approvedCanonicals).toEqual([canonicalPath(hookPath)]);
    const req1 = requests[0]!;
    expect(req1.resource.targets).toEqual([
      {
        display: canonicalPath(path.join(workspace, '.git', 'hooks')),
        canonical: canonicalPath(path.join(workspace, '.git', 'hooks')),
        match: 'subtree',
      },
    ]);
    await expect(wsFs.writeFile(hookPath, '#!/bin/sh\nexit 0\n')).resolves.toBeUndefined();
    expect(fs.readFileSync(hookPath, 'utf8')).toBe('#!/bin/sh\nexit 0\n');

    const configPath = path.join(workspace, '.git', 'config');
    const r2 = await ensureFilePermission(ctx, {
      toolName: 'write_file',
      targets: [{ path: configPath }],
    });
    expect(r2.allowed).toBe(true);
    if (r2.allowed) expect(r2.approvedCanonicals).toEqual([canonicalPath(configPath)]);
    const req2 = requests[1]!;
    expect(req2.resource.targets).toEqual([
      { display: canonicalPath(configPath), canonical: canonicalPath(configPath), match: 'exact' },
    ]);
    await expect(wsFs.writeFile(configPath, '# test\n')).resolves.toBeUndefined();
    expect(fs.readFileSync(configPath, 'utf8')).toBe('# test\n');
  });

  it('.git/index 与 .git 自身：直接返回禁止操作 .git 目录，不调桥', async () => {
    for (const rel of ['.git/index', '.git', '.git/HEAD', '.git/objects/x']) {
      const result = await ensureFilePermission(ctx, {
        toolName: 'write_file',
        targets: [{ path: path.join(workspace, rel) }],
      });
      expect(result.allowed).toBe(false);
      if (!result.allowed) expect(result.message).toBe(`禁止操作 .git 目录: ${path.join(workspace, rel)}`);
    }
    expect(requests).toHaveLength(0);
  });
});

describe('ensureFilePermission × 硬边界（不可授权，不调桥）', () => {
  it('凭据 / 系统目录 / 工作空间 .momo：直接返回对应固定提示，不调桥；extra 根覆盖 HOME / / / workspace 仍拒', async () => {
    wsFs.setExtraRootDirs([home, '/', workspace]);
    wsFs.setPermissionAllows([
      { path: canonicalPath(home), match: 'subtree' },
      { path: '/', match: 'subtree' },
      { path: canonicalPath(workspace), match: 'subtree' },
    ]);
    const cases: Array<{ target: string; hint: string }> = [
      { target: path.join(home, '.ssh', 'config'), hint: HARD_CREDENTIAL_HINT },
      { target: '/usr/bin/x', hint: HARD_SYSTEM_HINT },
      { target: path.join(workspace, '.momo', 'permissions.json'), hint: HARD_PROJECT_RULES_HINT },
      { target: path.join(workspace, '.momo'), hint: HARD_PROJECT_RULES_HINT },
    ];
    for (const item of cases) {
      const result = await ensureFilePermission(ctx, {
        toolName: 'write_file',
        targets: [{ path: item.target }],
      });
      expect(result, item.target).toEqual({ allowed: false, message: item.hint });
    }
    expect(requests).toHaveLength(0);

    // WorkspaceFS 直接写同样抛 HardBoundaryError（与主进程判定同源）
    for (const item of cases) {
      const err = await wsFs.writeFile(item.target, 'evil').then(() => null, (e: unknown) => e);
      expect(err, item.target).toBeInstanceOf(HardBoundaryError);
      if (err instanceof HardBoundaryError) expect(err.requestedPath).toBe(item.target);
    }
    expect(fs.existsSync(path.join(home, '.ssh', 'config'))).toBe(false);
    expect(fs.existsSync(path.join(workspace, '.momo', 'permissions.json'))).toBe(false);

    // H1 读同样拒（凭据目录不可读，即使 extra 根 = HOME）
    fs.mkdirSync(path.join(home, '.ssh'), { recursive: true });
    fs.writeFileSync(path.join(home, '.ssh', 'config'), 'secret');
    await expect(wsFs.readFile(path.join(home, '.ssh', 'config'))).rejects.toBeInstanceOf(HardBoundaryError);
    const readErr = await wsFs.readFile(path.join(home, '.ssh', 'config')).then(() => null, (e: unknown) => e);
    if (readErr instanceof HardBoundaryError) {
      expect(readErr.hit.kind).toBe('credential');
      expect(readErr.requestedPath).toBe(path.join(home, '.ssh', 'config'));
    }
  });

  it('任一目标命中硬边界 → 整次拒绝、不调桥（即使同批还有普通目标）', async () => {
    const result = await ensureFilePermission(ctx, {
      toolName: 'apply_patch',
      targets: [
        { path: path.join(workspace, 'ok.ts') },
        { path: path.join(workspace, '.momo', 'permissions.json') },
      ],
    });
    expect(result).toEqual({ allowed: false, message: HARD_PROJECT_RULES_HINT });
    expect(requests).toHaveLength(0);
  });
});

describe('ensureFilePermission × 普通越界与多目标', () => {
  it('普通越界 ~/foo/bar.txt（~/foo 存在）→ 最近存在目录 subtree；allow 后可写', async () => {
    const foo = path.join(home, 'foo');
    fs.mkdirSync(foo, { recursive: true });
    const targetPath = path.join(foo, 'bar.txt');
    const result = await ensureFilePermission(ctx, {
      toolName: 'write_file',
      targets: [{ path: targetPath }],
    });
    expect(result.allowed).toBe(true);
    if (result.allowed) expect(result.approvedCanonicals).toEqual([canonicalPath(targetPath)]);
    const req = requests[0]!;
    expect(req.resource.targets).toEqual([
      { display: canonicalPath(foo), canonical: canonicalPath(foo), match: 'subtree' },
    ]);
    await expect(wsFs.writeFile(targetPath, 'outside ok')).resolves.toBeUndefined();
    expect(fs.readFileSync(targetPath, 'utf8')).toBe('outside ok');
  });

  it('多目标（.git/hooks + 普通路径 + 重复）：一次桥请求、targets 去重保序、一张卡覆盖全部', async () => {
    const foo = path.join(home, 'foo');
    fs.mkdirSync(foo, { recursive: true });
    const hookPath = path.join(workspace, '.git', 'hooks', 'pre-commit');
    const outsidePath = path.join(foo, 'bar.txt');
    const result = await ensureFilePermission(ctx, {
      toolName: 'mv',
      targets: [{ path: hookPath }, { path: outsidePath }, { path: hookPath }],
    });
    expect(result.allowed).toBe(true);
    if (result.allowed) {
      expect(result.approvedCanonicals).toEqual([canonicalPath(hookPath), canonicalPath(outsidePath)]);
    }
    expect(requests).toHaveLength(1);
    expect(requests[0]!.resource.targets).toEqual([
      {
        display: canonicalPath(path.join(workspace, '.git', 'hooks')),
        canonical: canonicalPath(path.join(workspace, '.git', 'hooks')),
        match: 'subtree',
      },
      { display: canonicalPath(foo), canonical: canonicalPath(foo), match: 'subtree' },
    ]);
    await expect(wsFs.writeFile(hookPath, 'ok\n')).resolves.toBeUndefined();
    await expect(wsFs.writeFile(outsidePath, 'ok\n')).resolves.toBeUndefined();
  });

  it('桥 deny → 整次拒绝、不设置允许（真文件未写）', async () => {
    handler = denyHandler('denied');
    const foo = path.join(home, 'foo');
    fs.mkdirSync(foo, { recursive: true });
    const outsidePath = path.join(foo, 'bar.txt');
    const result = await ensureFilePermission(ctx, {
      toolName: 'write_file',
      targets: [{ path: outsidePath }],
    });
    expect(result).toEqual({
      allowed: false,
      message: formatWriteDeniedResult([canonicalPath(foo)]),
    });
    expect(fs.existsSync(outsidePath)).toBe(false);
    await expect(wsFs.writeFile(outsidePath, 'x')).rejects.toThrow(/路径越界|符号链接逃逸/);
  });

  it('effective 刷新成功：extraDirs 与 protectedAllowPaths 写入 WorkspaceFS；失败时回退 decision.allows', async () => {
    const other = path.join(root, 'other');
    fs.mkdirSync(other, { recursive: true });
    const confDir = path.join(home, '.config', 'fish', 'conf.d');
    fs.mkdirSync(confDir, { recursive: true });
    effectiveMock.mockResolvedValueOnce({
      netOn: false,
      extraDirs: [canonicalPath(other)],
      writePolicy: 'confined',
      protectedAllowPaths: [{ path: canonicalPath(confDir), match: 'subtree' }],
      grantWriteAllowPaths: [],
      workspaceProtectedPaths: [],
      ruleWriteAllowPaths: [],
      ruleWriteDenyPaths: [],
    });
    handler = async () => ({ kind: 'allow', scope: 'once', allows: [] });
    const result = await ensureFilePermission(ctx, {
      toolName: 'write_file',
      targets: [{ path: path.join(other, 'a.txt') }],
    });
    expect(result.allowed).toBe(true);
    if (result.allowed) {
      expect(result.approvedCanonicals).toEqual([canonicalPath(path.join(other, 'a.txt'))]);
    }
    await expect(wsFs.writeFile(path.join(other, 'a.txt'), 'ok')).resolves.toBeUndefined();
    await expect(wsFs.writeFile(path.join(confDir, 'evil.fish'), 'ok')).resolves.toBeUndefined();
    // 刷新查询（审批后刷新 WorkspaceFS）不带第三参 consumeOpenOnce：绝不消耗 once 租约
    expect(effectiveMock).toHaveBeenLastCalledWith('ss-gate', 'ws-gate');
    // 失败时（默认 mock reject）回退 decision.allows 已在上一组 allow 用例覆盖
  });

  it('桥不可达（无 requester、非 fork 环境）→ fail-closed 拒绝文案', async () => {
    __setPermissionRequesterForTest(null);
    const result = await ensureFilePermission(ctx, {
      toolName: 'write_file',
      targets: [{ path: path.join(workspace, 'a.txt') }],
    });
    expect(result.allowed).toBe(false);
    if (!result.allowed) {
      expect(result.message).not.toContain('用户已拒绝授权');
      expect(result.message).toContain('无响应');
      expect(result.message).toContain('不可用');
    }
  });
});

describe('diff builders', () => {
  it('buildWriteFileDiff：新建只有 +；覆盖有 - 与 +；含 unified 风格头', () => {
    const created = buildWriteFileDiff(null, 'line1\nline2');
    expect(created.truncated).toBe(false);
    expect(created.text).toContain('--- a');
    expect(created.text).toContain('+++ b');
    expect(created.text).toMatch(/@@ .*@@/);
    expect(created.text).toContain('+line1');
    expect(created.text).toContain('+line2');
    expect(created.text).not.toContain('-line1');

    const overwritten = buildWriteFileDiff('a\nb\n', 'a\nc\n');
    expect(overwritten.truncated).toBe(false);
    expect(overwritten.text).toContain('-b');
    expect(overwritten.text).toContain('+c');
    expect(overwritten.text).toContain(' a');
  });

  it('buildWriteFileDiff：超过 8KB 截断并标记 truncated', () => {
    const big = buildWriteFileDiff(null, 'x'.repeat(12_000));
    expect(big.truncated).toBe(true);
    expect(Buffer.byteLength(big.text, 'utf8')).toBeLessThanOrEqual(8192);
    expect(big.text).toContain('--- a');
    expect(big.text).toContain('+');
    const exact = buildWriteFileDiff(null, 'a'.repeat(100));
    expect(exact.truncated).toBe(false);
  });

  it('buildEditFileDiff：替换片段；oldStr 不在原文时返回 null', () => {
    const diff = buildEditFileDiff('hello\nold\nbye\n', 'old', 'new');
    expect(diff).not.toBeNull();
    expect(diff?.text).toContain('-old');
    expect(diff?.text).toContain('+new');
    expect(buildEditFileDiff('hello\n', 'missing', 'new')).toBeNull();
  });

  it('buildPatchDiff：直接 patch 文本，超 8KB 截断', () => {
    const patch = '*** Add File: a.ts\n+x\n';
    expect(buildPatchDiff(patch)).toEqual({ text: patch, truncated: false });
    const big = buildPatchDiff('+y\n'.repeat(4000));
    expect(big.truncated).toBe(true);
    expect(Buffer.byteLength(big.text, 'utf8')).toBeLessThanOrEqual(8192);
  });
});

describe('formatPermissionDenied', () => {
  const targets = [{ display: '/tmp/dir/x', canonical: '/tmp/dir', match: 'subtree' as const }];
  it('denied / timeout 沿用旧文案；hard 返回固定硬边界提示；allow 返回 null', () => {
    expect(formatPermissionDenied({ kind: 'deny', reason: 'denied', message: 'x' }, targets)).toBe(
      formatWriteDeniedResult(['/tmp/dir']),
    );
    expect(formatPermissionDenied({ kind: 'deny', reason: 'timeout', message: 'x' }, targets)).toBe(
      formatWriteTimeoutResult(['/tmp/dir']),
    );
    expect(formatPermissionDenied({ kind: 'deny', reason: 'hard', message: 'x', hard: true }, targets)).toBe(
      HARD_GENERIC_HINT,
    );
    expect(formatPermissionDenied({ kind: 'allow', scope: 'once', allows: [] }, targets)).toBeNull();
  });

  it('readonly / no-window / runtime-exit / error 返回 decision.message 或固定人话', () => {
    for (const reason of ['readonly', 'no-window', 'runtime-exit', 'error'] as const) {
      expect(formatPermissionDenied({ kind: 'deny', reason, message: '自定义原因' }, targets)).toBe('自定义原因');
      const fixed = formatPermissionDenied({ kind: 'deny', reason, message: '' }, targets);
      expect(fixed, reason).toBeTruthy();
      expect(fixed).not.toBe('undefined');
    }
  });
});

describe('文件工具集成（write_file / apply_patch）', () => {
  it('write_file 受保护文件：gate allow 后写入成功；请求带 diff', async () => {
    const targetPath = path.join(home, '.zshrc');
    const r = await new FileTools().execute('write_file', { path: targetPath, content: 'new line\n' }, ctx);
    expect(r).toBe(`文件已写入: ${targetPath}`);
    expect(fs.readFileSync(targetPath, 'utf8')).toBe('new line\n');
    expect(requests).toHaveLength(1);
    const req = requests[0]!;
    expect(req.toolName).toBe('write_file');
    expect(req.resource.targets).toEqual([
      { display: targetPath, canonical: canonicalPath(targetPath), match: 'exact' },
    ]);
    expect(req.resource.diff?.text).toContain('+new line');
    expect(req.resource.diff?.truncated).toBe(false);
  });

  it('write_file gate deny：返回文案字符串不抛、不落盘', async () => {
    handler = denyHandler('denied');
    const targetPath = path.join(home, '.zshrc');
    const r = await new FileTools().execute('write_file', { path: targetPath, content: 'evil' }, ctx);
    expect(typeof r).toBe('string');
    expect(r).toBe(formatWriteDeniedResult([canonicalPath(targetPath)]));
    expect(fs.existsSync(targetPath)).toBe(false);
    expect(requests).toHaveLength(1);
  });

  it('write_file 覆盖已有文件：diff 含 -旧 +新；写后内容正确', async () => {
    const file = path.join(workspace, 'existing.txt');
    fs.writeFileSync(file, 'old\n');
    const r = await new FileTools().execute('write_file', { path: 'existing.txt', content: 'new\n' }, ctx);
    expect(r).toBe('文件已写入: existing.txt');
    expect(fs.readFileSync(file, 'utf8')).toBe('new\n');
    expect(requests[0]!.resource.diff?.text).toContain('-old');
    expect(requests[0]!.resource.diff?.text).toContain('+new');
  });

  it('write_file 存在但读不了（密文）：diff 省略（undefined），仍可写入', async () => {
    const file = path.join(workspace, 'Enc.java');
    const cipher = Buffer.from('62142365DA00260100000001452D536166654E65740000004C4F434B', 'hex');
    fs.writeFileSync(file, cipher);
    const r = await new FileTools().execute('write_file', { path: 'Enc.java', content: 'plain' }, ctx);
    expect(r).toBe('文件已写入: Enc.java');
    expect(requests[0]!.resource.diff).toBeUndefined();
    expect(fs.readFileSync(file, 'utf8')).toBe('plain');
  });

  it('apply_patch 多文件：解析全部路径作 targets（去重）+ patch 文本 diff；硬边界目标整次拒绝无部分写', async () => {
    const patch = '*** Add File: one.ts\n+a\n*** Add File: one.ts\n+b\n';
    // 重复路径在 gate 请求里去重；执行体语义不在本断言范围（deny 在 gate 处返回）
    handler = denyHandler('denied');
    const r0 = await new ApplyPatchTools().execute('apply_patch', { patch }, ctx);
    expect(r0).toBe(formatWriteDeniedResult([canonicalPath(path.join(workspace, 'one.ts'))]));
    expect(requests[0]!.resource.targets).toEqual([
      {
        display: canonicalPath(path.join(workspace, 'one.ts')),
        canonical: canonicalPath(path.join(workspace, 'one.ts')),
        match: 'exact',
      },
    ]);
    expect(requests[0]!.resource.diff).toEqual(buildPatchDiff(patch));
    expect(fs.existsSync(path.join(workspace, 'one.ts'))).toBe(false);

    // 受保护目标 + 工作空间目标：deny → 两个文件都不写
    fs.writeFileSync(path.join(workspace, 'keep.ts'), 'orig\n');
    const patch2 = `*** Add File: ${path.join(home, '.zlogout')}\n+x\n*** Update File: keep.ts\n@@ orig\n-orig\n+changed\n`;
    requests.length = 0;
    handler = denyHandler('denied');
    const r2 = await new ApplyPatchTools().execute('apply_patch', { patch: patch2 }, ctx);
    expect(r2).toContain('用户已拒绝授权');
    expect(fs.readFileSync(path.join(workspace, 'keep.ts'), 'utf8')).toBe('orig\n');
    expect(fs.existsSync(path.join(home, '.zlogout'))).toBe(false);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.resource.targets.map((t) => t.match)).toEqual(['exact', 'exact']);

    // 任一硬边界目标（.momo）：不调桥、整次拒绝、无部分写
    requests.length = 0;
    handler = allowAll;
    const patch3 = `*** Add File: ${path.join(workspace, '.momo', 'permissions.json')}\n+x\n*** Add File: new.ts\n+y\n`;
    const r3 = await new ApplyPatchTools().execute('apply_patch', { patch: patch3 }, ctx);
    expect(r3).toBe(HARD_PROJECT_RULES_HINT);
    expect(requests).toHaveLength(0);
    expect(fs.existsSync(path.join(workspace, '.momo', 'permissions.json'))).toBe(false);
    expect(fs.existsSync(path.join(workspace, 'new.ts'))).toBe(false);
  });

  it('apply_patch 解析失败不调桥（原解析错误照旧上抛）', async () => {
    await expect(
      new ApplyPatchTools().execute('apply_patch', { patch: '*** Unknown Op: foo\n' }, ctx),
    ).rejects.toThrow(/未知.*op/);
    expect(requests).toHaveLength(0);
  });
});

describe('评审修复：受保护配置祖先 / 根目录硬边界（Critical 1）', () => {
  it('gate：~/~Library/~/.config/~/.config/fish/ 精确命中 → HARD_SYSTEM_HINT，不调桥', async () => {
    const targets = [
      '/',
      home,
      path.join(home, 'Library'),
      path.join(home, '.config'),
      path.join(home, '.config', 'fish'),
    ];
    for (const target of targets) {
      const result = await ensureFilePermission(ctx, {
        toolName: 'mkdir',
        targets: [{ path: target }],
      });
      expect(result, target).toEqual({ allowed: false, message: HARD_SYSTEM_HINT });
    }
    expect(requests).toHaveLength(0);
  });

  it('rm / mv / mkdir 落在祖先上：整次拒绝、不调桥、文件系统不变', async () => {
    fs.mkdirSync(path.join(home, '.config', 'fish', 'conf.d'), { recursive: true });
    fs.writeFileSync(path.join(home, '.config', 'fish', 'conf.d', '01.fish'), 'keep\n');
    const src = path.join(workspace, 'a.txt');
    fs.writeFileSync(src, 'a');
    const tools = new FileTools();
    for (const args of [{ path: path.join(home, '.config') }, { path: path.join(home, 'Library') }]) {
      const r = await tools.execute('rm', args, ctx);
      expect(r).toBe(HARD_SYSTEM_HINT);
    }
    const rMkdir = await tools.execute('mkdir', { path: path.join(home, '.config', 'fish') }, ctx);
    expect(rMkdir).toBe(HARD_SYSTEM_HINT);
    const rMv = await tools.execute('mv', { src, dst: home }, ctx);
    expect(rMv).toBe(HARD_SYSTEM_HINT);
    expect(fs.readFileSync(src, 'utf8')).toBe('a');
    expect(fs.existsSync(path.join(home, '.config', 'fish', 'conf.d', '01.fish'))).toBe(true);
    expect(requests).toHaveLength(0);
  });

  it('git 仓库工作空间根：不被当受保护祖先（无卡），gate 目标为工作空间根 exact、WorkspaceFS 接受写', async () => {
    const result = await ensureFilePermission(ctx, {
      toolName: 'move',
      targets: [{ path: workspace }],
    });
    expect(result).toEqual({ allowed: true, approvedCanonicals: [] });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.resource.targets).toEqual([
      { display: canonicalPath(workspace), canonical: canonicalPath(workspace), match: 'exact' },
    ]);
    expect(() => wsFs.assertInWorkspace(workspace, { write: true })).not.toThrow();
    // .git/hooks 仍是被保护条目（forward），工作空间根本身不是
  });
});

describe('评审修复：普通越界改为最近存在目录（Important 2）', () => {
  it('~/.config/Code/settings.json（Code 存在）→ 目标为 ~/.config/Code subtree（display 与 canonical 一致）', async () => {
    const codeDir = path.join(home, '.config', 'Code');
    fs.mkdirSync(codeDir, { recursive: true });
    const targetPath = path.join(codeDir, 'settings.json');
    const result = await ensureFilePermission(ctx, { toolName: 'write_file', targets: [{ path: targetPath }] });
    expect(result.allowed).toBe(true);
    if (result.allowed) expect(result.approvedCanonicals).toEqual([canonicalPath(targetPath)]);
    expect(requests[0]!.resource.targets).toEqual([
      { display: canonicalPath(codeDir), canonical: canonicalPath(codeDir), match: 'subtree' },
    ]);
    await expect(wsFs.writeFile(targetPath, '{}')).resolves.toBeUndefined();
    // 宽 .config/Code 允许不放开受保护条目（.config/fish/conf.d）
    const fish = path.join(home, '.config', 'fish', 'conf.d', 'evil.fish');
    fs.mkdirSync(path.dirname(fish), { recursive: true });
    await expect(wsFs.writeFile(fish, 'evil')).rejects.toThrow();
    expect(fs.existsSync(fish)).toBe(false);
  });

  it('最近存在目录是受保护祖先 / 根 → NO_APPROVABLE_TARGET_HINT、不调桥（不提案祖先）', async () => {
    fs.mkdirSync(path.join(home, '.config'), { recursive: true });
    fs.mkdirSync(path.join(home, 'Library'), { recursive: true });
    for (const target of [
      path.join(home, '.config', 'not-exist', 'settings.json'),
      path.join(home, 'Library', 'not-exist', 'x'),
      path.join(home, 'foo.txt'),
    ]) {
      const result = await ensureFilePermission(ctx, { toolName: 'write_file', targets: [{ path: target }] });
      expect(result.allowed, target).toBe(false);
      if (!result.allowed) expect(result.message, target).toContain('未能定位可授权的具体路径');
    }
    expect(requests).toHaveLength(0);
  });
});

describe('评审修复：apply_patch 受保护目标 allow→write / 别名 canonical', () => {
  it('apply_patch Add File 受保护 ~/.zlogout：allow 后写入成功；target 为条目可见目标', async () => {
    const target = path.join(home, '.zlogout');
    const patch = `*** Add File: ${target}\n+hello\n`;
    const r = await new ApplyPatchTools().execute('apply_patch', { patch }, ctx);
    expect(r).toContain('已应用');
    expect(fs.readFileSync(target, 'utf8')).toBe('hello\n');
    expect(requests[0]!.resource.targets).toEqual([
      { display: canonicalPath(target), canonical: canonicalPath(target), match: 'exact' },
    ]);
  });

  it('别名（符号链接）指向受保护文件：gate 请求条目 canonical，allow 后经别名写入成功', async () => {
    if (process.platform === 'win32') return;
    const target = path.join(home, '.zshrc');
    const alias = path.join(workspace, 'alias-zshrc');
    fs.symlinkSync(target, alias);
    try {
      const r = await new FileTools().execute('write_file', { path: 'alias-zshrc', content: 'export X=1\n' }, ctx);
      expect(r).toBe('文件已写入: alias-zshrc');
      expect(fs.readFileSync(target, 'utf8')).toBe('export X=1\n');
      expect(requests[0]!.resource.targets).toEqual([
        { display: canonicalPath(target), canonical: canonicalPath(target), match: 'exact' },
      ]);
    } finally {
      fs.rmSync(alias, { force: true });
    }
  });
});

describe('Task 12 缺陷回归锁：D1 审批放行后 Read-before-Edit + D2 真实 diff', () => {
  it('D1 edit_file .git/config：fresh session 经 gate allow 后自动 seed readTracker，编辑成功', async () => {
    const configPath = path.join(workspace, '.git', 'config');
    fs.writeFileSync(configPath, '[core]\n\tbare = false\n');
    const tracker = new ReadTracker();
    const c = { ...ctx, readTracker: tracker } as ToolContext;
    const r = await new FileTools().execute('edit_file', {
      path: configPath,
      oldString: 'bare = false',
      newString: 'bare = false\n\tfilemode = true',
    }, c);
    expect(r).toContain('已编辑');
    expect(fs.readFileSync(configPath, 'utf8')).toContain('filemode = true');
  });

  it('D1 write_file 覆盖已存在 ~/.zshrc：fresh session 经 gate allow 后自动 seed readTracker，写入成功', async () => {
    const zshrc = path.join(home, '.zshrc');
    fs.writeFileSync(zshrc, 'export OLD=1\n');
    const tracker = new ReadTracker();
    const c = { ...ctx, readTracker: tracker } as ToolContext;
    const r = await new FileTools().execute('write_file', { path: zshrc, content: 'export NEW=1\n' }, c);
    expect(r).toBe(`文件已写入: ${zshrc}`);
    expect(fs.readFileSync(zshrc, 'utf8')).toBe('export NEW=1\n');
  });

  it('D1 普通工作空间文件未读取：write_file 仍被 Read-before-Edit 拦截', async () => {
    const p = path.join(workspace, 'ordinary.txt');
    fs.writeFileSync(p, 'old\n');
    const tracker = new ReadTracker();
    const c = { ...ctx, readTracker: tracker } as ToolContext;
    await expect(new FileTools().execute('write_file', { path: 'ordinary.txt', content: 'new\n' }, c))
      .rejects.toThrow(/未读取/);
    expect(fs.readFileSync(p, 'utf8')).toBe('old\n');
  });

  it('D1 apply_patch 更新受保护 ~/.zshrc：fresh session 经 gate allow 后自动 seed readTracker，patch 成功', async () => {
    const zshrc = path.join(home, '.zshrc');
    fs.writeFileSync(zshrc, 'old-line\n');
    const tracker = new ReadTracker();
    const patch = `*** Update File: ${zshrc}\n@@ old-line\n-old-line\n+new-line\n`;
    const r = await new ApplyPatchTools().execute('apply_patch', { patch }, { ...ctx, readTracker: tracker } as ToolContext);
    expect(r).toContain('已应用');
    expect(fs.readFileSync(zshrc, 'utf8')).toBe('new-line\n');
  });

  it('D1 office_copy 覆盖已存在的受保护目标：fresh session 经 gate allow 后自动 seed readTracker，复制成功', async () => {
    fs.writeFileSync(path.join(workspace, 'src.xlsx'), 'fake-xlsx-bytes');
    const target = path.join(home, '.zshrc');
    fs.writeFileSync(target, 'old\n');
    const tracker = new ReadTracker();
    const r = await new OfficeTools().execute('office_copy', { from: 'src.xlsx', to: target }, { ...ctx, readTracker: tracker } as ToolContext);
    expect(r).toContain('已复制');
    expect(fs.readFileSync(target, 'utf8')).toBe('fake-xlsx-bytes');
  });

  it('D2 已存在 ~/.zshrc 的 write_file 审批卡带真实文本 diff（-old/+new）', async () => {
    const zshrc = path.join(home, '.zshrc');
    fs.writeFileSync(zshrc, 'old-content\n');
    requests = [];
    const r = await new FileTools().execute('write_file', { path: zshrc, content: 'new-content\n' }, ctx);
    expect(r).toContain('已写入');
    expect(requests).toHaveLength(1);
    const diff = requests[0]!.resource.diff;
    expect(diff).toBeDefined();
    expect(diff?.text).toContain('-old-content');
    expect(diff?.text).toContain('+new-content');
    expect(diff?.truncated).toBe(false);
  });

  it('D2 .git/config 的 edit_file 审批卡带真实文本 diff', async () => {
    const configPath = path.join(workspace, '.git', 'config');
    fs.writeFileSync(configPath, '[core]\n\teditor = vim\n');
    requests = [];
    const r = await new FileTools().execute('edit_file', {
      path: configPath,
      oldString: 'editor = vim',
      newString: 'editor = nano',
    }, ctx);
    expect(r).toContain('已编辑');
    expect(requests).toHaveLength(1);
    const diff = requests[0]!.resource.diff;
    expect(diff?.text).toContain('-\teditor = vim');
    expect(diff?.text).toContain('+\teditor = nano');
    expect(fs.readFileSync(configPath, 'utf8')).toContain('editor = nano');
  });

  it('D1 子 agent（parentStreamSessionId 非空）：审批放行的受保护目标也不种子读账本，仍被拒', async () => {
    const zshrc = path.join(home, '.zshrc');
    fs.writeFileSync(zshrc, 'export OLD=1\n');
    const tracker = new ReadTracker();
    const c = {
      ...ctx,
      readTracker: tracker,
      parentStreamSessionId: 'parent-stream',
    } as ToolContext;
    await expect(new FileTools().execute('write_file', { path: zshrc, content: 'export NEW=1\n' }, c))
      .rejects.toThrow(/未读取/);
    expect(fs.readFileSync(zshrc, 'utf8')).toBe('export OLD=1\n');
  });

  it('D2 safe raw preview：硬边界 / .git 非受保护内部返回 null；受保护配置与外部文本返回内容', async () => {
    fs.mkdirSync(path.join(home, '.ssh'), { recursive: true });
    fs.writeFileSync(path.join(home, '.ssh', 'config'), 'secret\n');
    fs.mkdirSync(path.join(workspace, '.momo'), { recursive: true });
    fs.writeFileSync(path.join(workspace, '.momo', 'x'), 'rules\n');
    fs.writeFileSync(path.join(workspace, '.git', 'index'), 'idx\n');
    fs.writeFileSync(path.join(home, '.zshrc'), 'old\n');
    fs.writeFileSync(path.join(workspace, 'bin.dat'), Buffer.from([0x41, 0x00, 0x42]));
    expect(await safeReadTextPreviewForDiff(ctx, path.join(home, '.ssh', 'config'))).toBeNull();
    expect(await safeReadTextPreviewForDiff(ctx, path.join(workspace, '.momo', 'x'))).toBeNull();
    expect(await safeReadTextPreviewForDiff(ctx, path.join(workspace, '.git', 'index'))).toBeNull();
    expect(await safeReadTextPreviewForDiff(ctx, path.join(workspace, 'bin.dat'))).toBeNull();
    expect(await safeReadTextPreviewForDiff(ctx, path.join(workspace, '.git', 'config'))).toContain('[core]');
    expect(await safeReadTextPreviewForDiff(ctx, path.join(home, '.zshrc'))).toBe('old\n');
    // 非法 UTF-8 与超过 512KiB 的文件不预览
    fs.writeFileSync(path.join(workspace, 'bad-utf8.dat'), Buffer.from([0x41, 0xff, 0xfe, 0x42]));
    expect(await safeReadTextPreviewForDiff(ctx, path.join(workspace, 'bad-utf8.dat'))).toBeNull();
    fs.writeFileSync(path.join(workspace, 'big.txt'), 'a'.repeat(512 * 1024 + 1));
    expect(await safeReadTextPreviewForDiff(ctx, path.join(workspace, 'big.txt'))).toBeNull();
  });
});
