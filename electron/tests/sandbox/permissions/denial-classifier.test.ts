// electron/tests/sandbox/permissions/denial-classifier.test.ts
// 沙箱拒绝分类器（设计 2026-12-26 §6.4 / §6.3）：D1 非写拒绝、硬边界、受保护配置可审批、
// 普通越界归一、签名兼容与祖先结构性保护。纯函数测试，不依赖 electron。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  classifySandboxDenial,
  extractDenialPaths,
  type DenialContext,
} from '../../../src/main/sandbox/permissions/denial-classifier';
import { canonicalPath } from '../../../src/main/sandbox/permissions/canonical-path';

let root = '';
let home = '';
let workspace = '';
let external = '';
let savedEnv: NodeJS.ProcessEnv;

function ctx(over: Partial<DenialContext> = {}): DenialContext {
  return {
    tag: 'seatbelt/net-on',
    command: '',
    stderr: '',
    stdout: '',
    home,
    workspaceDir: workspace,
    writeScope: 'confined',
    ...over,
  };
}

beforeAll(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'denial-classifier-')));
  home = path.join(root, 'home');
  workspace = path.join(root, 'workspace');
  external = path.join(root, 'external');
  fs.mkdirSync(path.join(home, '.ssh'), { recursive: true });
  fs.mkdirSync(path.join(home, '.config'), { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(path.join(workspace, '.momo'), { recursive: true });
  fs.mkdirSync(path.join(external, 'out'), { recursive: true });
  // 临时 HOME / Git 环境隔离（不读写真实家目录与全局 git 配置）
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
});

afterAll(() => {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('GIT_') || key === 'HOME' || key === 'XDG_CONFIG_HOME') delete process.env[key];
  }
  for (const [key, value] of Object.entries(savedEnv)) {
    if ((key.startsWith('GIT_') || key === 'HOME' || key === 'XDG_CONFIG_HOME') && value !== undefined) {
      process.env[key] = value;
    }
  }
  fs.rmSync(root, { recursive: true, force: true });
});

describe('classifySandboxDenial：非写拒绝（D1）', () => {
  it('ps / setuid 程序被拒 → not-write（含 /bin/bash 前缀的 exec 报错形态）', () => {
    expect(classifySandboxDenial(ctx({ command: 'ps aux', stderr: 'ps: Operation not permitted' })))
      .toEqual({ kind: 'not-write' });
    expect(classifySandboxDenial(ctx({ command: 'ps aux', stderr: '/bin/bash: /bin/ps: Operation not permitted' })))
      .toEqual({ kind: 'not-write' });
    expect(classifySandboxDenial(ctx({ command: 'sudo true', stderr: '/bin/bash: /usr/bin/sudo: Operation not permitted' })))
      .toEqual({ kind: 'not-write' });
    expect(classifySandboxDenial(ctx({ stderr: 'bash: exec: forbidden-exec-sugid' })))
      .toEqual({ kind: 'not-write' });
  });

  it('kill 对沙箱外进程发信号被拒 → not-write（带括号 pid 的真实形态）', () => {
    expect(classifySandboxDenial(ctx({
      command: 'kill -0 1',
      stderr: '/bin/bash: line 0: kill: (1) - Operation not permitted',
    }))).toEqual({ kind: 'not-write' });
    expect(classifySandboxDenial(ctx({
      command: 'kill -0 $!',
      stderr: 'kill: (123) - Operation not permitted',
    }))).toEqual({ kind: 'not-write' });
  });

  it('osascript / Apple Events 被拒 → not-write（含没有 EPERM 字面的执行错误）', () => {
    expect(classifySandboxDenial(ctx({
      command: 'osascript -e "tell application \\"Finder\\" to get name"',
      stderr: 'execution error: Not authorized to send Apple events to Finder. (1002)',
    }))).toEqual({ kind: 'not-write' });
    expect(classifySandboxDenial(ctx({
      command: 'osascript -e "return 1"',
      stderr: 'osascript: Operation not permitted',
    }))).toEqual({ kind: 'not-write' });
  });

  it('Operation not permitted 但无写语义证据 / 无路径 → not-write；完全无签名 → none', () => {
    expect(classifySandboxDenial(ctx({ command: 'true', stderr: 'Operation not permitted' })))
      .toEqual({ kind: 'not-write' });
    expect(classifySandboxDenial(ctx({ command: 'echo hi', stdout: 'error: Permission denied (os error 13)' })))
      .toEqual({ kind: 'not-write' });
    expect(classifySandboxDenial(ctx({ command: 'echo hi', stdout: 'ok', stderr: '' }))).toEqual({ kind: 'none' });
  });
});

describe('classifySandboxDenial：沙箱 tag 范围与 full-disk', () => {
  it('非沙箱 tag（unsandboxed:* / win-powershell）恒为 none', () => {
    const stderr = `mkdir: ${external}/newdir: Operation not permitted`;
    expect(classifySandboxDenial(ctx({ tag: 'unsandboxed:bwrap 未安装', stderr }))).toEqual({ kind: 'none' });
    expect(classifySandboxDenial(ctx({ tag: 'win-powershell', stderr }))).toEqual({ kind: 'none' });
  });

  it('full-disk 写域：普通路径写拒绝不 approvable（none），硬边界仍 hard-forbidden，受保护配置仍 approvable', () => {
    const full = { tag: 'seatbelt/net-on/fdw', writeScope: 'full-disk' as const };
    const ordinary = `mkdir: ${external}/newdir: Operation not permitted`;
    expect(classifySandboxDenial(ctx({ ...full, command: `mkdir ${external}/newdir`, stderr: ordinary })))
      .toEqual({ kind: 'none' });
    const hardErr = `mkdir: ${home}/.ssh/config: Operation not permitted`;
    expect(classifySandboxDenial(ctx({ ...full, command: `mkdir ${home}/.ssh/config`, stderr: hardErr })))
      .toMatchObject({ kind: 'hard-forbidden', hard: { kind: 'credential' } });
    const protectedErr = `/bin/bash: ${home}/.zshrc: Operation not permitted`;
    const protectedDenial = classifySandboxDenial(ctx({ ...full, command: 'true >> ~/.zshrc', stderr: protectedErr }));
    expect(protectedDenial.kind).toBe('approvable');
    if (protectedDenial.kind === 'approvable') {
      expect(protectedDenial.targets).toEqual([
        { display: path.join(home, '.zshrc'), canonical: canonicalPath(path.join(home, '.zshrc')), match: 'exact' },
      ]);
    }
  });
});

describe('classifySandboxDenial：硬边界', () => {
  it('凭据目录 / 系统目录 / 项目规则目录写拒绝 → hard-forbidden 含正确 kind（full-disk 同样）', () => {
    const cases: Array<{ p: string; command: string; kind: 'credential' | 'system' | 'project_rules' }> = [
      { p: path.join(home, '.ssh', 'config'), command: `mkdir ${path.join(home, '.ssh', 'config')}`, kind: 'credential' },
      { p: '/usr/lib/momo-x', command: 'mkdir /usr/lib/momo-x', kind: 'system' },
      { p: path.join(workspace, '.momo', 'permissions.json'), command: `mkdir ${path.join(workspace, '.momo', 'permissions.json')}`, kind: 'project_rules' },
    ];
    for (const c of cases) {
      const stderr = `mkdir: ${c.p}: Operation not permitted`;
      for (const full of [false, true]) {
        const denial = classifySandboxDenial(ctx({
          ...(full ? { tag: 'seatbelt/net-on/fdw', writeScope: 'full-disk' as const } : {}),
          command: c.command,
          stderr,
        }));
        expect(denial.kind, `${c.kind} full=${full}`).toBe('hard-forbidden');
        if (denial.kind === 'hard-forbidden') {
          expect(denial.hard.kind).toBe(c.kind);
          expect(denial.target).toBe(canonicalPath(c.p));
        }
      }
    }
  });
});

describe('classifySandboxDenial：受保护配置可审批（目标为条目自身）', () => {
  it('~/.zshrc 与 ~/.gitconfig → approvable，exact 条目自身，不归并到 ~', () => {
    for (const rel of ['.zshrc', '.gitconfig']) {
      const target = path.join(home, rel);
      const denial = classifySandboxDenial(ctx({
        command: `true >> ~/${rel}`,
        stderr: `/bin/bash: ${target}: Operation not permitted`,
      }));
      expect(denial.kind, rel).toBe('approvable');
      if (denial.kind === 'approvable') {
        expect(denial.targets, rel).toEqual([
          { display: target, canonical: canonicalPath(target), match: 'exact' },
        ]);
      }
    }
  });

  it('工作空间 .git/hooks/pre-commit 与 .git/config → approvable，条目自身 exact / subtree，不归并到工作空间根', () => {
    const hooksTarget = path.join(workspace, '.git', 'hooks', 'pre-commit');
    const hooksDenial = classifySandboxDenial(ctx({
      command: `touch ${hooksTarget}`,
      stderr: `touch: ${hooksTarget}: Operation not permitted`,
    }));
    expect(hooksDenial.kind).toBe('approvable');
    if (hooksDenial.kind === 'approvable') {
      expect(hooksDenial.targets).toEqual([
        {
          display: path.join(workspace, '.git', 'hooks'),
          canonical: canonicalPath(path.join(workspace, '.git', 'hooks')),
          match: 'subtree',
        },
      ]);
    }
    const configTarget = path.join(workspace, '.git', 'config');
    const configDenial = classifySandboxDenial(ctx({
      command: `echo x >> ${configTarget}`,
      stderr: `/bin/bash: ${configTarget}: Operation not permitted`,
    }));
    expect(configDenial.kind).toBe('approvable');
    if (configDenial.kind === 'approvable') {
      expect(configDenial.targets).toEqual([
        {
          display: path.join(workspace, '.git', 'config'),
          canonical: canonicalPath(path.join(workspace, '.git', 'config')),
          match: 'exact',
        },
      ]);
    }
  });
});

describe('classifySandboxDenial：普通越界归一与无目标', () => {
  it('绝对路径 → 最近存在目录 subtree；相对路径按 cwd 归一（工作空间）', () => {
    const absolute = classifySandboxDenial(ctx({
      command: `mkdir ${external}/newdir`,
      stderr: `mkdir: ${external}/newdir: Operation not permitted`,
    }));
    expect(absolute.kind).toBe('approvable');
    if (absolute.kind === 'approvable') {
      expect(absolute.targets).toEqual([
        { display: canonicalPath(external), canonical: canonicalPath(external), match: 'subtree' },
      ]);
    }
    const relative = classifySandboxDenial(ctx({
      command: 'mkdir out',
      stderr: 'mkdir: out: Operation not permitted',
      cwd: workspace,
    }));
    expect(relative.kind).toBe('approvable');
    if (relative.kind === 'approvable') {
      expect(relative.targets).toEqual([
        { display: canonicalPath(workspace), canonical: canonicalPath(workspace), match: 'subtree' },
      ]);
    }
  });

  it('SYSTEM_ROOT_DENYLIST 拒绝归一目标；写拒绝但无可提取路径 / 目标全被拒 → 不 approvable（none）', () => {
    expect(classifySandboxDenial(ctx({
      command: 'mkdir /var/momo-denial-none/x',
      stderr: 'mkdir: /var/momo-denial-none/x: Operation not permitted',
    }))).toEqual({ kind: 'none' });
    expect(classifySandboxDenial(ctx({
      command: 'sed -i s/a/b/ src/main.ts',
      stderr: "sed: couldn't open temporary file: Read-only file system",
    }))).toEqual({ kind: 'none' });
  });

  it('最多 3 条目标且去重保序', () => {
    const dirs = [1, 2, 3, 4].map((i) => {
      const dir = path.join(external, `d${i}`);
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    });
    const stderr = [
      `mkdir: ${dirs[0]}/a: Operation not permitted`,
      `mkdir: ${dirs[1]}/a: Operation not permitted`,
      `mkdir: ${dirs[2]}/a: Operation not permitted`,
      `mkdir: ${dirs[3]}/a: Operation not permitted`,
    ].join('\n');
    const denial = classifySandboxDenial(ctx({ command: 'mkdir -p x', stderr }));
    expect(denial.kind).toBe('approvable');
    if (denial.kind === 'approvable') {
      expect(denial.targets).toHaveLength(3);
      expect(denial.targets.map((t) => t.canonical)).toEqual(dirs.slice(0, 3).map((d) => canonicalPath(d)));
    }
  });
});

describe('classifySandboxDenial：签名保留与路径提取', () => {
  it('Read-only file system 与 stdout 中的 cargo 错误仍识别', () => {
    const readOnly = classifySandboxDenial(ctx({
      command: 'cp a b',
      stderr: `${external}/out/a: Read-only file system`,
      cwd: workspace,
    }));
    expect(readOnly.kind).toBe('approvable');
    if (readOnly.kind === 'approvable') {
      expect(readOnly.targets[0]?.canonical).toBe(canonicalPath(path.join(external, 'out')));
    }
    const cargo = [
      '    Updating crates.io index',
      'error: failed to download `fastrand v2.5.0`',
      '',
      'Caused by:',
      `  failed to open ${home}/.cargo/registry/cache/index.crates.io-6f17d22bba15001f/fastrand-2.5.0.crate`,
      '',
      'Caused by:',
      '  Operation not permitted (os error 1)',
    ].join('\n');
    const cargoDenial = classifySandboxDenial(ctx({ command: 'cargo build', stdout: cargo }));
    expect(cargoDenial.kind).toBe('approvable');
    if (cargoDenial.kind === 'approvable') {
      expect(cargoDenial.targets.map((t) => t.canonical)).toEqual([canonicalPath(path.join(home, '.cargo'))]);
    }
  });

  it('Node 形态 Error: EPERM 报错行不误提 Error；路径只来自引号里的目标', () => {
    const err = `Error: EPERM: operation not permitted, open '${home}/.zshrc'\n    at Object.openSync (node:fs:597:3)`;
    expect(extractDenialPaths('', err, '', workspace)).toEqual([path.join(home, '.zshrc')]);
    const denial = classifySandboxDenial(ctx({ command: 'node -e "…"', stderr: err, cwd: workspace }));
    expect(denial.kind).toBe('approvable');
    if (denial.kind === 'approvable') {
      expect(denial.targets).toEqual([
        { display: path.join(home, '.zshrc'), canonical: canonicalPath(path.join(home, '.zshrc')), match: 'exact' },
      ]);
    }
    const ordinaryErr = `Error: EPERM: operation not permitted, rename '${external}/newdir/a' -> '${external}/newdir/b'`;
    const ordinary = classifySandboxDenial(ctx({ command: 'node -e "…"', stderr: ordinaryErr, cwd: workspace }));
    expect(ordinary.kind).toBe('approvable');
    if (ordinary.kind === 'approvable') {
      expect(ordinary.targets.map((t) => t.canonical)).toEqual([canonicalPath(external)]);
    }
  });

  it('extractDenialPaths 旧语料：cargo / cp / 相对 cwd / 去重上限 / 无路径 / 无签名 / . 段', () => {
    const cargo = 'error: failed to open /Users/tester/.cargo/registry/cache/a.crate\n\nCaused by:\n  Operation not permitted (os error 1)';
    expect(extractDenialPaths('cargo build', '', cargo))
      .toContain('/Users/tester/.cargo/registry/cache/a.crate');
    expect(extractDenialPaths('cp a /opt/x', 'cp: /opt/x: Operation not permitted', ''))
      .toContain('/opt/x');
    expect(extractDenialPaths('something', 'Operation not permitted', '')).toEqual([]);
    const many = [
      'failed to open /a/1: Operation not permitted',
      'failed to open /b/2: denied',
      'cannot create /c/3: error',
      'failed /d/4: error',
    ].join('\n');
    const out = extractDenialPaths('x', many, '');
    expect(out).toHaveLength(3);
    expect(new Set(out).size).toBe(3);
    expect(extractDenialPaths('mkdir -p out/build', 'mkdir: out: Operation not permitted', '', '/ws/dape'))
      .toEqual(['/ws/dape/out']);
    expect(extractDenialPaths('mkdir -p out', 'mkdir: out: Operation not permitted')).toEqual([]);
    expect(extractDenialPaths(
      'sed -i s/a/b/ src/main.ts',
      "ls: ok\nsed: couldn't open temporary file out/sedXYZ: Read-only file system",
      '',
      '/ws/proj',
    )).toEqual(['/ws/proj/out/sedXYZ']);
  });
});

describe('classifySandboxDenial：祖先结构性保护路径不外泄为可授权目标', () => {
  it('~ / ~/.config / <home>/. 报错行 → hard-forbidden（不 approvable）', () => {
    const ancestor = path.join(home, '.config');
    const errs: Array<{ command: string; stderr: string; target: string }> = [
      { command: `mkdir ${ancestor}`, stderr: `mkdir: ${ancestor}: Operation not permitted`, target: ancestor },
      { command: `touch ${home}`, stderr: `touch: ${home}: Operation not permitted`, target: home },
      {
        command: 'cp -Rp src/. ~/',
        stderr: `cp: utimensat: ${home}/.: Operation not permitted`,
        target: home,
      },
    ];
    for (const item of errs) {
      const denial = classifySandboxDenial(ctx({ command: item.command, stderr: item.stderr, cwd: workspace }));
      expect(denial.kind, item.stderr).toBe('hard-forbidden');
      if (denial.kind === 'hard-forbidden') {
        expect(denial.target).toBe(canonicalPath(item.target));
      }
    }
    // 祖先之下的普通路径不是祖先——照常可审批（HOME 第一级归并）
    const child = classifySandboxDenial(ctx({
      command: `mkdir ${ancestor}/momo-probe`,
      stderr: `mkdir: ${ancestor}/momo-probe: Operation not permitted`,
      cwd: workspace,
    }));
    expect(child.kind).toBe('approvable');
    if (child.kind === 'approvable') {
      expect(child.targets.map((t) => t.canonical)).toEqual([canonicalPath(ancestor)]);
    }
  });
});
