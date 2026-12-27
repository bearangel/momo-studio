// electron/tests/sandbox/network-trust.test.ts
// handleNetTrustOp（effective 单 op，修订 B 双态 + v2.5 两字段 payload +
// 2026-10-03 extraDirs）。v2.5 工具链授权机制（policy 开关 + 预置清单）已整体
// 移除：toolchainOn 字段已从契约下线；2026-11-05 全盘可写（spec §5.5）起
// payload = { netOn, extraDirs, writePolicy } 三字段——writePolicy 随 settings
// 下行，子进程桥规范化兜底 confined（新旧混跑安全）。2026-12-24 打开外部应用
// 同意（设计 §5.1/§5.3）起 payload 新增 openExternal = 全局 always ∪ 会话授权。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

// 设置读取故障分支注入点（其余用例走真实 testOverride 钩子，mock 收窄到单函数）
const { settingsBoom } = vi.hoisted(() => ({ settingsBoom: { value: false } }));

vi.mock('../../src/main/sandbox/settings', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/sandbox/settings')>();
  return {
    ...actual,
    getSandboxSettings: () => {
      if (settingsBoom.value) throw new Error('DB 异常');
      return actual.getSandboxSettings();
    },
  };
});

import { handleNetTrustOp } from '../../src/main/sandbox/network-trust';
import { __setSandboxSettingsForTest } from '../../src/main/sandbox/settings';
import {
  grantWriteDirs,
  __clearWriteGrantsForTest,
} from '../../src/main/sandbox/write-grant';
import { grantSessionOpen } from '../../src/main/sandbox/open-grant';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { addPermissionGrant, appendUserRule } from '../../src/main/sandbox/permissions/store';
import {
  consumeOnceOpenExternal,
  grantOnceOpenExternal,
  __resetPermissionServiceForTest,
} from '../../src/main/sandbox/permissions/service';
import { buildPolicy } from '../../src/main/sandbox/policy';
import { renderSeatbeltProfile } from '../../src/main/sandbox/macos';
import { canonicalPath } from '../../src/main/sandbox/permissions/canonical-path';

/** 测试用 settings 构造器：2026-11-05 起 SandboxSettings 含 mode/networkPolicy/writePolicy（默认 confined）；
 * 2026-12-24 起含 openExternalPolicy（默认 request） */
function settings(
  mode: 'strict' | 'permissive',
  networkPolicy: 'deny' | 'allow',
  openExternalPolicy: 'request' | 'always' = 'request',
) {
  return { mode, networkPolicy, writePolicy: 'confined' as const, openExternalPolicy };
}

const SSN = 'ssn-trust-1';
const tmpRoot = path.join(os.tmpdir(), `net-trust-test-${Date.now()}`);
const emptyProtection = { protectedAllowPaths: [], grantWriteAllowPaths: [], workspaceProtectedPaths: [], ruleWriteAllowPaths: [], ruleWriteDenyPaths: [] };

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  __clearWriteGrantsForTest();
  __resetPermissionServiceForTest();
  __setSandboxSettingsForTest(settings('strict', 'allow'));
});
afterEach(() => {
  __setSandboxSettingsForTest(null);
  __resetPermissionServiceForTest();
  __clearWriteGrantsForTest();
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

describe('handleNetTrustOp（effective 单 op 路由，修订 B 双态 + v2.5 两字段 payload）', () => {
  it('真实 Git 工作空间的自定义 hooks 路径与会话授权经有效态输出', async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'permission-real-git-'));
    try {
      const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], {
        stdio: 'pipe', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
      });
      git('init');
      git('config', 'core.hooksPath', 'custom-hooks');
      const root = fs.realpathSync(repo);
      const hooks = path.join(root, 'custom-hooks');
      fs.mkdirSync(hooks);
      const db = getDb();
      db.prepare('INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES (?, ?, ?, ?)').run('ws-git', '仓库', repo, 'owner');
      db.prepare('INSERT INTO sessions (id, workspace_id, title, title_auto, kind, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?, ?)').run('session-git', 'ws-git', '测试', 'chat', Date.now(), Date.now());
      db.prepare('INSERT INTO messages (id, session_id, sender, event_type, body, stream_session_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('message-git', 'session-git', 'agent-test', 'message', '', 'stream-git', Date.now(), Date.now());
      addPermissionGrant('session', 'session-git', { effect: 'allow', resource: { kind: 'file_write', path: hooks }, match: 'subtree' });
      const result = await handleNetTrustOp({ type: 'net-trust-op', requestId: 'real-git', op: 'effective', streamSessionId: 'stream-git', workspaceId: 'wrong-ws' });
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(result.error);
      expect(result.payload.workspaceProtectedPaths).toEqual([hooks, path.join(root, '.git/config')]);
      expect(result.payload.protectedAllowPaths).toEqual([{ path: hooks, match: 'subtree' }]);
      expect(result.payload.extraDirs).not.toContain(hooks);
    } finally { fs.rmSync(repo, { recursive: true, force: true }); }
  });
  it('普通文件的会话与工作空间精确授权输出为独立 literal 授权', async () => {
    getDb().prepare('INSERT INTO messages (id, session_id, sender, event_type, body, stream_session_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('m-exact', 's-exact', 'agent-test', 'message', '', 'stream-exact', Date.now(), Date.now());
    addPermissionGrant('session', 's-exact', { effect: 'allow', resource: { kind: 'file_write', path: '/tmp/session-exact' }, match: 'exact' });
    addPermissionGrant('workspace', 'ws-exact', { effect: 'allow', resource: { kind: 'file_write', path: '/tmp/workspace-exact' }, match: 'exact' });
    const r = await handleNetTrustOp({ type: 'net-trust-op', requestId: 'exact', op: 'effective', streamSessionId: 'stream-exact', workspaceId: 'ws-exact' });
    expect(r.ok).toBe(true);
    if (!r.ok) throw new Error(r.error);
    const grants = [{ path: canonicalPath('/tmp/session-exact'), match: 'exact' }, { path: canonicalPath('/tmp/workspace-exact'), match: 'exact' }];
    expect(r.payload.grantWriteAllowPaths).toEqual(grants);
    expect(r.payload.extraDirs).toEqual([]);
    const profile = renderSeatbeltProfile(buildPolicy(tmpRoot, false, r.payload.extraDirs, r.payload.writePolicy, false, r.payload));
    for (const grant of grants) expect(profile).toContain(`(allow file-write* (literal "${grant.path}"))`);
  });
  it('编译受保护授权、普通 allow 和具体 deny，通配规则不编译', async () => {
    const oldHome = process.env.HOME;
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'permission-home-'));
    try {
      process.env.HOME = home;
      const base = fs.realpathSync(home);
      const rc = path.join(base, '.zshrc');
      const ordinary = path.join(base, 'ordinary');
      addPermissionGrant('workspace', 'ws-a', { effect: 'allow', resource: { kind: 'file_write', path: rc }, match: 'exact' });
      appendUserRule({ type: 'file', op: 'write', path: ordinary, effect: 'allow', match: 'exact' });
      appendUserRule({ type: 'file', op: 'write', path: rc, effect: 'deny', match: 'exact' });
      appendUserRule({ type: 'file', op: 'write', path: `${base}/wild/*`, effect: 'deny' });
      const result = await handleNetTrustOp({ type: 'net-trust-op', requestId: 'protected', op: 'effective', streamSessionId: SSN, workspaceId: 'ws-a' });
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.payload.protectedAllowPaths).toEqual([{ path: rc, match: 'exact' }]);
        expect(result.payload.ruleWriteAllowPaths).toEqual([{ path: ordinary, match: 'exact' }]);
        expect(result.payload.ruleWriteDenyPaths).toEqual([{ path: rc, match: 'exact' }]);
        expect(result.payload.extraDirs).not.toContain(rc);
      }
    } finally {
      if (oldHome === undefined) delete process.env.HOME;
      else process.env.HOME = oldHome;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
  it('policy=allow → { ok:true, payload:{ netOn:true, extraDirs:[] } }', async () => {
    __setSandboxSettingsForTest(settings('strict', 'allow'));
    const r = await handleNetTrustOp({ type: 'net-trust-op', requestId: 'r1', op: 'effective', streamSessionId: SSN });
    expect(r).toEqual({ ok: true, payload: { netOn: true, extraDirs: [], writePolicy: 'confined', openExternal: false, ...emptyProtection } });
  });

  it('policy=deny → { ok:true, payload:{ netOn:false, extraDirs:[] } }', async () => {
    __setSandboxSettingsForTest(settings('strict', 'deny'));
    const r = await handleNetTrustOp({ type: 'net-trust-op', requestId: 'r2', op: 'effective', streamSessionId: SSN });
    expect(r).toEqual({ ok: true, payload: { netOn: false, extraDirs: [], writePolicy: 'confined', openExternal: false, ...emptyProtection } });
  });

  it('载荷非对象 → ok:false（中文错误，不裸抛）', async () => {
    const r = await handleNetTrustOp('not-an-object');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain('载荷形状非法');
  });

  it('op 非 effective（如三态时代遗留 wait）→ ok:false', async () => {
    const r = await handleNetTrustOp({ type: 'net-trust-op', requestId: 'r3', op: 'wait', streamSessionId: SSN, resultText: 'x' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain('载荷形状非法');
  });

  it('requestId / streamSessionId 缺失或空 → ok:false（形状防线逐字段）', async () => {
    const noId = await handleNetTrustOp({ type: 'net-trust-op', op: 'effective', streamSessionId: SSN });
    expect(noId.ok).toBe(false);
    const emptyId = await handleNetTrustOp({ type: 'net-trust-op', requestId: '', op: 'effective', streamSessionId: SSN });
    expect(emptyId.ok).toBe(false);
    const noSsn = await handleNetTrustOp({ type: 'net-trust-op', requestId: 'r4', op: 'effective' });
    expect(noSsn.ok).toBe(false);
  });

  it('type 非 net-trust-op → ok:false', async () => {
    const r = await handleNetTrustOp({ type: 'other-op', requestId: 'r5', op: 'effective', streamSessionId: SSN });
    expect(r.ok).toBe(false);
  });

  it('设置读取抛错 → ok:false 降级（不挂死、不裸抛——错误路径专项）', async () => {
    const settingsMod = await import('../../src/main/sandbox/settings');
    const spy = vi.spyOn(settingsMod, 'getSandboxSettings').mockImplementation(() => {
      throw new Error('DB 异常');
    });
    const r = await handleNetTrustOp({ type: 'net-trust-op', requestId: 'r6', op: 'effective', streamSessionId: SSN });
    spy.mockRestore();
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain('网络策略读取失败');
  });
});

describe('effective extraDirs 两层合成（spec §6.1，2026-10-04 工具链机制移除）', () => {
  it('流属于真实会话时，普通授权只取会话所属工作空间，不混入载荷中的其他空间', async () => {
    const db = getDb();
    db.prepare('INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES (?, ?, ?, ?)').run('ws-real', '真实', '/tmp/ws-real', 'owner');
    db.prepare('INSERT INTO sessions (id, workspace_id, title, title_auto, kind, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?, ?)').run('s-real', 'ws-real', '测试', 'chat', Date.now(), Date.now());
    db.prepare('INSERT INTO messages (id, session_id, sender, event_type, body, stream_session_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('m-real', 's-real', 'agent-test', 'message', '', 'stream-real', Date.now(), Date.now());
    grantWriteDirs('workspace', 'ws-real', ['/tmp/grant-real']);
    grantWriteDirs('workspace', 'ws-other', ['/tmp/grant-other']);
    const r = await handleNetTrustOp({ type: 'net-trust-op', requestId: 'owner', op: 'effective', streamSessionId: 'stream-real', workspaceId: 'ws-other' });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.payload.extraDirs).toContain('/tmp/grant-real');
      expect(r.payload.extraDirs).not.toContain('/tmp/grant-other');
    }
  });
  it('workspace 授权参与合成（streamSessionId 无消息映射 → session 层缺省）', async () => {
    grantWriteDirs('workspace', 'ws-a', ['/tmp/ws-grant']);
    const r = await handleNetTrustOp({
      type: 'net-trust-op', requestId: 'e1', op: 'effective',
      streamSessionId: SSN, workspaceId: 'ws-a',
    });
    expect(r).toEqual({ ok: true, payload: { netOn: true, extraDirs: ['/tmp/ws-grant'], writePolicy: 'confined', openExternal: false, ...emptyProtection } });
  });

  it('streamSessionId 经 messages 映射命中 → session 层参与合成', async () => {
    grantWriteDirs('session', 's-map', ['/tmp/session-grant']);
    getDb()
      .prepare(
        'INSERT INTO messages (id, session_id, sender, event_type, body, stream_session_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run('m-1', 's-map', 'agent-x', 'message', '', 'ss-map', Date.now(), Date.now());
    const r = await handleNetTrustOp({
      type: 'net-trust-op', requestId: 'e2', op: 'effective',
      streamSessionId: 'ss-map', workspaceId: 'ws-a',
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.payload.extraDirs).toContain('/tmp/session-grant');
    }
  });

  it('#roll 后缀流映射最新行 → session 层仍参与（终审 I1，spec §5.3 前缀语义）', async () => {
    grantWriteDirs('session', 's-roll', ['/tmp/roll-grant']);
    // rename 模型：流 roll 时同一消息行的 stream_session_id 被改写为 #roll 后缀，
    // base 形态的行不再存在——精确匹配必然落空（终审 I1 的真实形态）
    getDb()
      .prepare(
        'INSERT INTO messages (id, session_id, sender, event_type, body, stream_session_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run('m-rolled', 's-roll', 'agent-x', 'message', '', 'ss-roll#roll2', Date.now(), Date.now());
    // 子进程持 base ssi——必须经 roll 语义拿到 session 层
    const r = await handleNetTrustOp({
      type: 'net-trust-op', requestId: 'e4', op: 'effective',
      streamSessionId: 'ss-roll', workspaceId: 'ws-a',
    });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.payload.extraDirs).toContain('/tmp/roll-grant');
  });

  it('旧载荷（无 workspaceId）→ extraDirs 恒空数组不抛错（兼容铁律）', async () => {
    grantWriteDirs('workspace', 'ws-a', ['/tmp/ws-grant']);
    const r = await handleNetTrustOp({ type: 'net-trust-op', requestId: 'e3', op: 'effective', streamSessionId: SSN });
    expect(r).toEqual({ ok: true, payload: { netOn: true, extraDirs: [], writePolicy: 'confined', openExternal: false, ...emptyProtection } });
  });

  it('session ∪ workspace 两层并集去重（同一路径双源 → 单条）', async () => {
    const dual = path.join(os.tmpdir(), `dual-l3-${Date.now()}`);
    fs.mkdirSync(dual, { recursive: true });
    grantWriteDirs('session', 's-map', [dual]);
    grantWriteDirs('workspace', 'ws-l3', [dual]);
    // 注入一条 messages 行以让 session 键被命中
    getDb()
      .prepare(
        'INSERT INTO messages (id, session_id, sender, event_type, body, stream_session_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run('m-map', 's-map', 'agent-x', 'message', '', SSN, Date.now(), Date.now());
    const r = await handleNetTrustOp({
      type: 'net-trust-op', requestId: 'l3-dedup', op: 'effective',
      streamSessionId: SSN, workspaceId: 'ws-l3',
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      // realpath 归一后匹配（macOS /tmp → /private/tmp 等情况）
      const norm = fs.realpathSync(dual);
      expect(r.payload.extraDirs.filter((d) => d === norm)).toHaveLength(1);
    }
  });

  it('payload 形状锁：恰好 {netOn, extraDirs, writePolicy, openExternal} 四键——抗复活锁（toolchainOn 不应再现；writePolicy 2026-11-05 起为合法第三键；openExternal 2026-12-24 起为合法第四键）', async () => {
    const r = await handleNetTrustOp({
      type: 'net-trust-op', requestId: 'shape-lock', op: 'effective',
      streamSessionId: SSN, workspaceId: 'ws-a',
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(Object.keys(r.payload).sort()).toEqual(['extraDirs', 'grantWriteAllowPaths', 'netOn', 'openExternal', 'protectedAllowPaths', 'ruleWriteAllowPaths', 'ruleWriteDenyPaths', 'workspaceProtectedPaths', 'writePolicy']);
      expect(r.payload).not.toHaveProperty('toolchainOn');
    }
  });

  it('settings writePolicy=full-disk → payload 下行 full-disk（设置翻转经桥即生效）', async () => {
    __setSandboxSettingsForTest({ mode: 'strict', networkPolicy: 'allow', writePolicy: 'full-disk' });
    const r = await handleNetTrustOp({
      type: 'net-trust-op', requestId: 'fdw-down', op: 'effective', streamSessionId: SSN, workspaceId: 'ws-a',
    });
    expect(r).toEqual({ ok: true, payload: { netOn: true, extraDirs: [], writePolicy: 'full-disk', openExternal: false, ...emptyProtection } });
  });
});
// === 2026-10-15 会话验收 P1-3 回归锁：子链流（parent 非 NULL 行）的 session 层
// 授权合成——旧 getLatestMessageByStreamSessionId 对子链恒 null，子链 covered
// 轮询查不到 session 授权（授权了也白授）。resolveStreamOwner 含子链行。
describe('effective extraDirs 子链流合成（P1-3，2026-10-15）', () => {
  it('子链流（parent_stream_session_id 非 NULL）→ session 层授权命中', async () => {
    grantWriteDirs('session', 's-sub', ['/tmp/sub-grant']);
    getDb()
      .prepare(
        `INSERT INTO messages (id, session_id, sender, event_type, body, stream_session_id, parent_stream_session_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run('m-sub', 's-sub', 'agent-coder-Ab12Cd', 'message', '', 'ss-sub-chain', 'ss-pm-flow', Date.now(), Date.now());
    const r = await handleNetTrustOp({
      type: 'net-trust-op', requestId: 'e-sub', op: 'effective',
      streamSessionId: 'ss-sub-chain', workspaceId: 'ws-a',
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.payload.extraDirs).toContain('/tmp/sub-grant');
    }
  });
});

// 打开外部应用有效态：用户规则与会话授权。
describe('effective openExternal 有效态（2026-12-24 §5.1/§5.3）', () => {
  it('工作空间授权经真实会话归属或载荷回退传递，其他空间不受影响', async () => {
    const db = getDb();
    db.prepare('INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES (?, ?, ?, ?)').run('ws-open', '测试', '/tmp/none', 'owner');
    db.prepare('INSERT INTO sessions (id, workspace_id, title, title_auto, kind, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?, ?)').run('s-ws-open', 'ws-open', '测试', 'chat', Date.now(), Date.now());
    db.prepare('INSERT INTO messages (id, session_id, sender, event_type, body, stream_session_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('m-ws-open', 's-ws-open', 'agent-x', 'message', '', 'ss-ws-open', Date.now(), Date.now());
    addPermissionGrant('workspace', 'ws-open', { effect: 'allow', resource: { kind: 'open_external' } });
    const call = (streamSessionId: string, workspaceId?: string) => handleNetTrustOp({ type: 'net-trust-op', requestId: 'ws-open', op: 'effective', streamSessionId, ...(workspaceId ? { workspaceId } : {}) });
    expect(await call('ss-ws-open')).toMatchObject({ ok: true, payload: { openExternal: true } });
    expect(await call('ss-missing', 'ws-open')).toMatchObject({ ok: true, payload: { openExternal: true } });
    expect(await call('ss-missing', 'ws-other')).toMatchObject({ ok: true, payload: { openExternal: false } });
    expect(await call('ss-ws-open', 'ws-other')).toMatchObject({ ok: true, payload: { openExternal: true } });
  });
  it('全局允许规则 → openExternal: true', async () => {
    const { appendUserRule } = await import('../../src/main/sandbox/permissions/store');
    appendUserRule({ type: 'open_external', effect: 'allow' });
    const r = await handleNetTrustOp({
      type: 'net-trust-op', requestId: 'open-always', op: 'effective', streamSessionId: SSN,
    });
    expect(r).toEqual({
      ok: true,
      payload: { netOn: true, extraDirs: [], writePolicy: 'confined', openExternal: true, ...emptyProtection },
    });
  });

  it('会话已授权 → true；未授权且全局 request → false', async () => {
    grantSessionOpen('s-open');
    getDb()
      .prepare(
        'INSERT INTO messages (id, session_id, sender, event_type, body, stream_session_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run('m-open', 's-open', 'agent-x', 'message', '', 'ss-open', Date.now(), Date.now());
    const granted = await handleNetTrustOp({
      type: 'net-trust-op', requestId: 'open-session-yes', op: 'effective', streamSessionId: 'ss-open',
    });
    expect(granted.ok).toBe(true);
    if (granted.ok) expect(granted.payload.openExternal).toBe(true);

    getDb()
      .prepare(
        'INSERT INTO messages (id, session_id, sender, event_type, body, stream_session_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run('m-no', 's-no', 'agent-x', 'message', '', 'ss-no', Date.now(), Date.now());
    const notGranted = await handleNetTrustOp({
      type: 'net-trust-op', requestId: 'open-session-no', op: 'effective', streamSessionId: 'ss-no',
    });
    expect(notGranted.ok).toBe(true);
    if (notGranted.ok) expect(notGranted.payload.openExternal).toBe(false);
  });

  it('子链流 id 解析到同一聊天会话 → 该会话的授权生效', async () => {
    grantSessionOpen('s-chain');
    getDb()
      .prepare(
        `INSERT INTO messages (id, session_id, sender, event_type, body, stream_session_id, parent_stream_session_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run('m-chain', 's-chain', 'agent-coder-Ab12Cd', 'message', '', 'ss-chain-child', 'ss-chain-parent', Date.now(), Date.now());
    const r = await handleNetTrustOp({
      type: 'net-trust-op', requestId: 'open-chain', op: 'effective', streamSessionId: 'ss-chain-child',
    });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.payload.openExternal).toBe(true);
  });

  it('会话解析失败（流 id 查不到消息行）→ false（空输入专项）', async () => {
    grantSessionOpen('s-someone');
    const r = await handleNetTrustOp({
      type: 'net-trust-op', requestId: 'open-unresolved', op: 'effective', streamSessionId: 'ss-no-such-row',
    });
    expect(r).toEqual({
      ok: true,
      payload: { netOn: true, extraDirs: [], writePolicy: 'confined', openExternal: false, ...emptyProtection },
    });
  });
});

// 一次性命令租约（2026-12-26 设计 §8.2 / 2026-12-27 修复）：
// 只有 spawn 前那次 effective 查询带 consumeOpenOnce=true 才消费租约（对应下一条 bash spawn）；
// 无 flag / false 的 effective 查询（审批后刷新等）绝不消耗。
describe('effective openExternal 一次性租约（once）', () => {
  function seedStream(streamSessionId: string, sessionId: string, workspaceId = 'ws-once'): void {
    const db = getDb();
    db.prepare('INSERT OR IGNORE INTO workspaces (id, name, directory_path, owner_id) VALUES (?, ?, ?, ?)').run(workspaceId, '一次性测试', '/tmp/none', 'owner');
    db.prepare('INSERT OR IGNORE INTO sessions (id, workspace_id, title, title_auto, kind, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?, ?)').run(sessionId, workspaceId, '一次性会话', 'chat', Date.now(), Date.now());
    db.prepare('INSERT INTO messages (id, session_id, sender, event_type, body, stream_session_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(`m-${streamSessionId}`, sessionId, 'agent-x', 'message', '', streamSessionId, Date.now(), Date.now());
  }
  const effective = (streamSessionId: string, workspaceId?: string, consumeOpenOnce?: boolean) =>
    handleNetTrustOp({
      type: 'net-trust-op',
      requestId: 'once-effective',
      op: 'effective',
      streamSessionId,
      ...(workspaceId === undefined ? {} : { workspaceId }),
      ...(consumeOpenOnce === undefined ? {} : { consumeOpenOnce }),
    });

  it('once 租约：带 consumeOpenOnce 的首次 effective 为 true 并消费，第二次 false；不同聊天会话互不影响', async () => {
    seedStream('ss-once-a', 's-once-a');
    seedStream('ss-once-b', 's-once-b');
    grantOnceOpenExternal('s-once-a');
    expect(await effective('ss-once-a', undefined, true)).toMatchObject({ ok: true, payload: { openExternal: true } });
    expect(await effective('ss-once-a', undefined, true)).toMatchObject({ ok: true, payload: { openExternal: false } });
    expect(await effective('ss-once-b', undefined, true)).toMatchObject({ ok: true, payload: { openExternal: false } });
    grantOnceOpenExternal('s-once-b');
    expect(await effective('ss-once-a', undefined, true)).toMatchObject({ ok: true, payload: { openExternal: false } });
    expect(await effective('ss-once-b', undefined, true)).toMatchObject({ ok: true, payload: { openExternal: true } });
    expect(await effective('ss-once-b', undefined, true)).toMatchObject({ ok: true, payload: { openExternal: false } });
  });

  it('无 flag / consumeOpenOnce=false 的 effective 不消耗租约，随后 flag=true 才消费一次', async () => {
    seedStream('ss-once-nocon', 's-once-nocon');
    grantOnceOpenExternal('s-once-nocon');
    expect(await effective('ss-once-nocon')).toMatchObject({ ok: true, payload: { openExternal: false } });
    expect(await effective('ss-once-nocon', undefined, false)).toMatchObject({ ok: true, payload: { openExternal: false } });
    // 前两次都没消耗：带 flag 的第一次仍拿到 true，再下一次才 false
    expect(await effective('ss-once-nocon', undefined, true)).toMatchObject({ ok: true, payload: { openExternal: true } });
    expect(await effective('ss-once-nocon', undefined, true)).toMatchObject({ ok: true, payload: { openExternal: false } });
  });

  it('持久 allow 同时存在时带 flag 也先消费一次 once 租约；不带 flag 的刷新查询不消耗租约', async () => {
    seedStream('ss-once-p', 's-once-p');
    addPermissionGrant('session', 's-once-p', { effect: 'allow', resource: { kind: 'open_external' } });
    grantOnceOpenExternal('s-once-p');
    // 刷新查询（无 flag）：openExternal 来自持久 allow，租约保持未消费
    expect(await effective('ss-once-p')).toMatchObject({ ok: true, payload: { openExternal: true } });
    expect(await effective('ss-once-p', undefined, true)).toMatchObject({ ok: true, payload: { openExternal: true } });
    // 带 flag 的 spawn 查询已消费租约
    expect(consumeOnceOpenExternal('s-once-p')).toBe(false);
    expect(await effective('ss-once-p', undefined, true)).toMatchObject({ ok: true, payload: { openExternal: true } });
    expect(consumeOnceOpenExternal('s-once-p')).toBe(false);
  });

  it('租约 2 分钟过期后带 flag 的 effective 为 false', async () => {
    vi.useFakeTimers();
    try {
      seedStream('ss-once-exp', 's-once-exp');
      grantOnceOpenExternal('s-once-exp');
      vi.advanceTimersByTime(120_000);
      expect(await effective('ss-once-exp', undefined, true)).toMatchObject({ ok: true, payload: { openExternal: false } });
      expect(consumeOnceOpenExternal('s-once-exp')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('流解析不到会话时带 flag 也不消耗任何租约（run_js 无会话同口径）', async () => {
    seedStream('ss-once-u', 's-once-u');
    grantOnceOpenExternal('s-once-u');
    expect(await effective('ss-unknown', undefined, true)).toMatchObject({ ok: true, payload: { openExternal: false } });
    expect(consumeOnceOpenExternal('s-once-u')).toBe(true);
  });

  it('consumeOpenOnce 非布尔 → ok:false（形状防线，不消耗租约）', async () => {
    seedStream('ss-once-bad', 's-once-bad');
    grantOnceOpenExternal('s-once-bad');
    const r = await handleNetTrustOp({
      type: 'net-trust-op', requestId: 'once-bad', op: 'effective', streamSessionId: 'ss-once-bad', consumeOpenOnce: 'yes',
    });
    expect(r.ok).toBe(false);
    expect(consumeOnceOpenExternal('s-once-bad')).toBe(true);
  });

  it('工作空间授权经流归属仍生效；带 flag 且同时有租约时也先消费一次 lease', async () => {
    seedStream('ss-once-w', 's-once-w', 'ws-once-grant');
    addPermissionGrant('workspace', 'ws-once-grant', { effect: 'allow', resource: { kind: 'open_external' } });
    grantOnceOpenExternal('s-once-w');
    // 不带 flag 的查询不消耗租约
    expect(await effective('ss-once-w')).toMatchObject({ ok: true, payload: { openExternal: true } });
    expect(await effective('ss-once-w', undefined, true)).toMatchObject({ ok: true, payload: { openExternal: true } });
    // 持久 allow 已允许，但带 flag 的 spawn 查询仍先消费租约
    expect(consumeOnceOpenExternal('s-once-w')).toBe(false);
  });

  it('迁移标记缺失时旧 sandboxOpenExternalPolicy=always 仍兼容 allow', async () => {
    const db = getDb();
    db.prepare("INSERT OR REPLACE INTO kv_store (key, value, updated_at) VALUES (?, ?, datetime('now'))")
      .run('global_settings', JSON.stringify({ sandboxOpenExternalPolicy: 'always' }));
    db.prepare("DELETE FROM kv_store WHERE key = 'permission_legacy_migrated_v1'").run();
    expect(await effective('ss-legacy')).toMatchObject({ ok: true, payload: { openExternal: true } });
  });
});
