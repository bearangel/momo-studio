// electron/tests/agent/tools/sandbox-write-hint.test.ts
// 沙箱写拦截提示层（设计 2026-12-26 §6.3 / §6.4）：固定提示文案、classifier 薄包装与归一。
// 分类与路径提取已迁入 sandbox/permissions/denial-classifier（唯一判定点）；本文件只锁提示与委托。
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  detectWriteBlocked,
  hintForDenial,
  hardHintFor,
  isDirCovered,
  normalizeGrantDirs,
  WRITE_BLOCKED_HINT,
  PROTECTED_WRITE_HINT,
  HARD_CREDENTIAL_HINT,
  HARD_SYSTEM_HINT,
  HARD_PROJECT_RULES_HINT,
  HARD_GENERIC_HINT,
  NO_APPROVABLE_TARGET_HINT,
  NO_SESSION_APPROVAL_HINT,
} from '../../../src/main/agent/tools/sandbox-write-hint';
import { classifySandboxDenial } from '../../../src/main/sandbox/permissions/denial-classifier';

describe('固定提示文案（2026-12-26 §6.3 / §6.4）', () => {
  it('WRITE_BLOCKED_HINT（等待审批）逐字', () => {
    expect(WRITE_BLOCKED_HINT).toBe(
      '⚠ 工作空间外路径写入被沙箱拦截。系统已弹出授权卡并暂停等待用户处置：用户放行后本命令会自动重试；用户拒绝时你会收到明确的拒绝结果。请勿用临时目录或缓存重定向绕过，也勿在等待期间尝试其他写入路径。',
    );
  });

  it('四类硬边界提示与无目标 / 无会话提示逐字固定', () => {
    expect(HARD_CREDENTIAL_HINT).toBe(
      '⚠ 这是凭据目录（如 ~/.ssh、~/.gnupg），沙箱始终禁止读取与写入，也不可通过授权放开。不要换路径、换工具或经别的程序绕过；需要这些信息请直接告诉用户。',
    );
    expect(HARD_SYSTEM_HINT).toBe(
      '⚠ 这是受保护的系统目录或受保护配置条目的祖先目录，沙箱始终禁止写入，也不可通过授权放开。不要换路径、换工具或经别的程序绕过；需要改动请直接告诉用户。',
    );
    expect(HARD_PROJECT_RULES_HINT).toBe(
      '⚠ 项目规则目录（.momo/）不可被 Agent 写入、删除或改名，也不可通过授权放开。项目规则由用户维护；不要换路径、换工具或经别的程序绕过。',
    );
    expect(HARD_GENERIC_HINT).toBe(
      '⚠ 这属于不可授权的沙箱硬边界，沙箱始终拒绝该操作，也不可通过授权放开。不要换路径、换工具或经别的程序绕过；需要改动请直接告诉用户。',
    );
    expect(NO_APPROVABLE_TARGET_HINT).toBe(
      '⚠ 沙箱拒绝了这次写入，但未能定位可授权的具体路径（或目标属于不可授权的系统根），不会弹出授权卡。请根据输出调整命令，或与用户协商。',
    );
    expect(NO_SESSION_APPROVAL_HINT).toBe(
      '⚠ 沙箱拒绝了这次写入；当前通道没有会话上下文，不会弹出授权卡。请与用户协商，或请用户在设置中调整权限 / 写入范围后再试。',
    );
  });

  it('自启动位置不可授权旧文案已移除（兼容别名指向通用硬边界提示）', () => {
    expect(PROTECTED_WRITE_HINT).toBe(HARD_GENERIC_HINT);
    for (const text of [WRITE_BLOCKED_HINT, PROTECTED_WRITE_HINT, HARD_CREDENTIAL_HINT, HARD_SYSTEM_HINT, HARD_PROJECT_RULES_HINT, HARD_GENERIC_HINT, NO_APPROVABLE_TARGET_HINT]) {
      expect(text).not.toContain('自启动位置');
      expect(text).not.toContain('授权卡也放不开');
    }
  });
});

describe('hintForDenial / hardHintFor（委托 classifier 结果映射提示）', () => {
  const Home = os.homedir();
  it('classifier 各类结果映射到对应固定提示', () => {
    const approvable = classifySandboxDenial({
      tag: 'seatbelt/net-on', command: 'echo x >> ~/.zshrc', stderr: `/bin/bash: ${Home}/.zshrc: Operation not permitted`,
      stdout: '', home: Home, writeScope: 'confined',
    });
    expect(hintForDenial(approvable, true)).toBe(WRITE_BLOCKED_HINT);

    const hardCred = classifySandboxDenial({
      tag: 'seatbelt/net-on', command: `cat ${Home}/.ssh/id_rsa`,
      stderr: `${Home}/.ssh/id_rsa: Operation not permitted`, stdout: '', home: Home,
    });
    expect(hardCred.kind).toBe('hard-forbidden');
    expect(hintForDenial(hardCred, true)).toBe(HARD_CREDENTIAL_HINT);

    const hardSystem = classifySandboxDenial({
      tag: 'seatbelt/net-on', command: 'mkdir /usr/lib/x', stderr: 'mkdir: /usr/lib/x: Operation not permitted',
      stdout: '', home: Home,
    });
    expect(hintForDenial(hardSystem, true)).toBe(HARD_SYSTEM_HINT);

    const hardRules = classifySandboxDenial({
      tag: 'seatbelt/net-on', command: 'mkdir /ws/.momo/x', stderr: 'mkdir: /ws/.momo/x: Operation not permitted',
      stdout: '', home: Home, workspaceDir: '/ws',
    });
    expect(hintForDenial(hardRules, true)).toBe(HARD_PROJECT_RULES_HINT);

    expect(hardHintFor({ kind: 'credential', path: '/h/.ssh' })).toBe(HARD_CREDENTIAL_HINT);
    expect(hardHintFor({ kind: 'system', path: '/usr' })).toBe(HARD_SYSTEM_HINT);
    expect(hardHintFor({ kind: 'project_rules', path: '/ws/.momo' })).toBe(HARD_PROJECT_RULES_HINT);
    expect(hardHintFor({ kind: 'unknown' as never, path: '/x' })).toBe(HARD_GENERIC_HINT);

    const noTarget = classifySandboxDenial({
      tag: 'seatbelt/net-on', command: 'sed -i s/a/b/ x', stderr: "sed: couldn't open temporary file: Read-only file system",
      stdout: '', home: Home,
    });
    expect(noTarget).toEqual({ kind: 'none' });
    expect(hintForDenial(noTarget, true)).toBe(NO_APPROVABLE_TARGET_HINT);
    expect(hintForDenial(noTarget, false)).toBeNull();

    const notWrite = classifySandboxDenial({
      tag: 'seatbelt/net-on', command: 'kill -0 1',
      stderr: '/bin/bash: line 0: kill: (1) - Operation not permitted', stdout: '', home: Home,
    });
    expect(hintForDenial(notWrite, true)).toBeNull();
  });
});

describe('detectWriteBlocked 委托 classifier 新语义', () => {
  const home = os.homedir();
  it('写拒绝（可审批 / 硬边界 / 无目标写签名）→ true；非写拒绝 → false', () => {
    const cargoStdout = `error: failed to download x\n\nCaused by:\n  failed to open ${home}/.cargo/registry/cache/a.crate\n\nCaused by:\n  Operation not permitted (os error 1)`;
    expect(detectWriteBlocked('seatbelt/net-on', '', cargoStdout)).toBe(true);
    expect(detectWriteBlocked('bwrap/net-on', 'cp: /usr/local/momo-test/x: Operation not permitted', '')).toBe(true);
    expect(detectWriteBlocked('seatbelt/net-off', "sed: couldn't open temporary file: Read-only file system", '')).toBe(true);
    expect(detectWriteBlocked('seatbelt/net-on', 'Operation not permitted', '')).toBe(false); // D1：无写线索
    expect(detectWriteBlocked('seatbelt/net-on', `/bin/bash: ${home}/.ssh/id_rsa: Operation not permitted`, '')).toBe(true);
  });

  it('非沙箱 tag 不触发；无签名不触发', () => {
    expect(detectWriteBlocked('win-powershell', '', 'Read-only file system')).toBe(false);
    expect(detectWriteBlocked('unsandboxed:reason', 'Operation not permitted', '')).toBe(false);
    expect(detectWriteBlocked('seatbelt/net-on', 'some noise', '')).toBe(false);
  });

  it('full-disk 写域：相对 .ssh 的裸 EPERM 是 not-write（不触发）；绝对凭据路径归 hard（仍算拒绝）', () => {
    const relative = 'ls: .ssh: Operation not permitted\nls: .kube: Operation not permitted';
    expect(detectWriteBlocked('seatbelt/net-on/fdw', relative, '')).toBe(false);
    expect(detectWriteBlocked('seatbelt/net-on', relative, '')).toBe(false);
    const absolute = `ls: ${home}/.ssh: Operation not permitted`;
    expect(detectWriteBlocked('seatbelt/net-on/fdw', absolute, '')).toBe(true);
  });
});

describe('normalizeGrantDirs（委托 classifier 归一：显示即所授）', () => {
  const home = os.homedir();

  it('HOME 下路径归并到 HOME 第一级（~/.cargo/registry/x → ~/.cargo）', () => {
    expect(normalizeGrantDirs([path.join(home, '.cargo/registry/cache/a.crate')], home))
      .toEqual([path.join(home, '.cargo')]);
  });

  it('非 HOME 路径取最近存在祖先（/tmp 必存在；realpath 一致化——darwin 为 /private/tmp）', () => {
    expect(normalizeGrantDirs(['/tmp/momo-sb-123/a/b/c.sb'], '/nonexistent-home'))
      .toEqual([fs.realpathSync('/tmp')]);
  });

  it('安全归一（终审 C1）：symlink 候选解析为真实目标——显示=所授=存储', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-hint-sym-'));
    try {
      const realDir = path.join(tmp, 'real-target');
      fs.mkdirSync(realDir);
      const link = path.join(tmp, 'pass');
      fs.symlinkSync(realDir, link);
      const out = normalizeGrantDirs([path.join(link, 'x.crate')], home);
      expect(out).toEqual([fs.realpathSync(realDir)]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('安全归一（终审 C1）：.. 段词法消解后再展示——不授含 .. 的原始串', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-hint-dot-'));
    try {
      const a = path.join(tmp, 'a');
      fs.mkdirSync(a);
      const out = normalizeGrantDirs([path.join(a, '..', 'a', 'f.crate')], '/nonexistent-home');
      expect(out).toEqual([fs.realpathSync(a)]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('安全归一（终审 I4）：文件命中不算目录——上溯到目录；系统根目录拒绝', () => {
    const out1 = normalizeGrantDirs(['/bin/ls'], '/nonexistent-home');
    expect(out1).toEqual([]);
    expect(normalizeGrantDirs(['/etc/hosts2/deep/x'], '/nonexistent-home')).toEqual([]);
    fs.mkdirSync('/usr/local', { recursive: true });
    expect(normalizeGrantDirs(['/usr/local/foo/bar'], '/nonexistent-home')).toEqual(['/usr/local']);
  });

  it('HOME 一级天然去重 + 上限 3', () => {
    const out = normalizeGrantDirs([
      path.join(home, '.cargo/registry/a'),
      path.join(home, '.cargo/git/db/b'),
      path.join(home, '.rustup/toolchains/c'),
      path.join(home, '.go/d'),
    ], home);
    expect(out).toEqual([
      path.join(home, '.cargo'),
      path.join(home, '.rustup'),
      path.join(home, '.go'),
    ]);
  });
});

describe('isDirCovered（授权目录覆盖判定）', () => {
  it('精确命中', () => {
    expect(isDirCovered('/private/tmp', ['/private/tmp'])).toBe(true);
  });
  it('子路径命中（授权父目录覆盖其下路径）', () => {
    expect(isDirCovered('/private/tmp/momo-grant-live', ['/private/tmp'])).toBe(true);
    expect(isDirCovered('/private/tmp/a/b/c.txt', ['/private/tmp'])).toBe(true);
  });
  it('非子路径不命中（前缀字符串陷阱）', () => {
    expect(isDirCovered('/private/tmp-x', ['/private/tmp'])).toBe(false);
    expect(isDirCovered('/private/var/tmp', ['/private/tmp'])).toBe(false);
  });
  it('空授权清单恒 false', () => {
    expect(isDirCovered('/anything', [])).toBe(false);
  });
});

// 判定只住在一处（源码读取型锁）：分类、路径提取、签名与系统根拒绝清单只在
// denial-classifier 一处；sandbox-write-hint 只做提示与薄包装，不再有第二份实现。
describe('判定只住在一处（源码读取型锁）', () => {
  const SRC_MAIN = path.resolve(__dirname, '../../../src/main');
  const ALLOWED = new Set(['sandbox/permissions/denial-classifier.ts']);
  const PRIMITIVES = ['UTILITY_ERROR_PATH', 'PATH_TOKEN', 'SYSTEM_ROOT_DENYLIST', 'WRITE_DENY_SIGNATURES'];

  function listTs(dir: string): string[] {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((ent) => {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) return listTs(full);
      return ent.name.endsWith('.ts') ? [full] : [];
    });
  }

  it('提取 / 分类原语只出现在 denial-classifier，其它源码（含 sandbox-write-hint）没有第二份', () => {
    const offenders: string[] = [];
    for (const file of listTs(SRC_MAIN)) {
      const rel = path.relative(SRC_MAIN, file).split(path.sep).join('/');
      if (ALLOWED.has(rel)) continue;
      const raw = fs.readFileSync(file, 'utf8');
      for (const prim of PRIMITIVES) {
        if (raw.includes(prim)) offenders.push(`${rel}: ${prim}`);
      }
    }
    expect(offenders).toEqual([]);
    const hintSource = fs.readFileSync(path.join(SRC_MAIN, 'agent/tools/sandbox-write-hint.ts'), 'utf8');
    expect(hintSource).not.toContain('自启动位置');
    expect(hintSource).not.toContain('function detectWriteBlocked');
  });
});
