// electron/tests/sandbox/write-blocked-emit.test.ts
// 主进程事件检测（spec 2026-10-03 §5.1/§5.3）：批次 tool_call_result 命中 →
// 组装 writeBlocked 信号（command 跨批环形缓存关联；session/ws 经 messages 解析）。
import { describe, it, expect, beforeEach, afterEach, vi, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// electron API 假件（照 stream-relay.test 形态——进程边界 DI）
const mockSend = vi.fn();
import { __setElectronApisForTest } from '../../src/main/electron-access';
import { setPermissionPendingHooks, setWriteDeniedBroadcaster } from '../../src/main/sandbox/write-blocked-emit';

// M2.2 P2-1：deny 广播链注入（生产接线在 delegation-runner 装载期；测试直注 spy）
const { mockBroadcastDeny } = vi.hoisted(() => ({ mockBroadcastDeny: vi.fn((): boolean => false) }));
setWriteDeniedBroadcaster(mockBroadcastDeny);

beforeAll(() => {
  __setElectronApisForTest({
    BrowserWindow: {
      getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: mockSend } }],
    },
    ipcMain: { handle: vi.fn() },
  });
});
afterAll(() => {
  __setElectronApisForTest(null);
});
import {
  inspectEventBatch,
  writeBlockedFromChildMsg,
  listPendingWriteBlocked,
  clearPendingOnGrant,
  clearPendingOnDeny,
  markSessionReadonly,
  isReadonlySession,
  consumeReadonlyDenied,
  __resetInspectStateForTest,
} from '../../src/main/sandbox/write-blocked-emit';
import type { MessageEventRow } from '../../src/main/storage/messages/events-repo';
import { HARD_GENERIC_HINT } from '../../src/main/agent/tools/sandbox-write-hint';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';

const tmpRoot = path.join(os.tmpdir(), `write-blocked-emit-test-${Date.now()}`);

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  __resetInspectStateForTest();
});
afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

let seq = 0;
function mkStart(callId: string, command: string): MessageEventRow {
  seq += 1;
  return {
    id: `e-${callId}-s-${seq}`, messageId: 'm-1', seq, eventType: 'tool_call_start',
    payload: { callId, toolName: 'bash', args: { command } }, createdAt: Date.now(),
  };
}
function mkResult(callId: string, result: string): MessageEventRow {
  seq += 1;
  return {
    id: `e-${callId}-r-${seq}`, messageId: 'm-1', seq, eventType: 'tool_call_result',
    payload: { callId, toolName: 'bash', result, success: false }, createdAt: Date.now(),
  };
}

// 语料用真实 home（emit 内部取 os.homedir()——HOME 一级归并分支）。
// result 为子进程拼好的完整形态：exit_code + sandbox tag 行（终审 I2 检测依据）+ stdout 错误段
const HOME = os.homedir();
const CARGO_FAIL = `exit_code: 1

sandbox: seatbelt/net-on

error: failed to open ${HOME}/.cargo/registry/cache/a.crate

Caused by:
  Operation not permitted (os error 1)`;

describe('inspectEventBatch（spec §5.3）', () => {
  it('start+result 同批：命中 → dirs 归一 + command 关联', () => {
    const sig = inspectEventBatch([mkStart('c1', 'cargo build'), mkResult('c1', CARGO_FAIL)]);
    expect(sig).not.toBeNull();
    expect(sig!.command).toBe('cargo build');
    expect(sig!.dirs).toEqual([path.join(HOME, '.cargo')]); // HOME 一级归一
  });

  it('start 先批、result 后批：环形缓存跨批关联 command', () => {
    expect(inspectEventBatch([mkStart('c2', 'cargo run')])).toBeNull();
    const sig = inspectEventBatch([mkResult('c2', CARGO_FAIL)]);
    expect(sig?.command).toBe('cargo run');
  });

  it('非 bash / 未命中签名批次 → null', () => {
    const nonBash: MessageEventRow = { ...mkResult('c3', CARGO_FAIL), payload: { callId: 'c3', toolName: 'write_file', result: CARGO_FAIL } };
    expect(inspectEventBatch([nonBash])).toBeNull();
    expect(inspectEventBatch([mkResult('c4', 'ok output')])).toBeNull();
  });

  it('消息行在库：sessionId/workspaceId 经 messages 解析', () => {
    getDb()
      .prepare(
        'INSERT INTO messages (id, session_id, sender, event_type, body, stream_session_id, workspace_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run('m-1', 's-resolve', 'agent-x', 'message', '', 'ss-resolve', 'w-resolve', Date.now(), Date.now());
    const sig = inspectEventBatch([mkStart('c5', 'x'), mkResult('c5', CARGO_FAIL)]);
    expect(sig?.sessionId).toBe('s-resolve');
    expect(sig?.workspaceId).toBe('w-resolve');
  });


  it('result 文本无沙箱 tag 行（permissive/unsandboxed）→ 不触发（终审 I2）', () => {
    // 同样的 EPERM 文本但没有 sandbox: seatbelt|bwrap 行——真实系统权限错误不弹卡
    const plainFail = 'error: cannot write /etc/hosts\nOperation not permitted';
    expect(inspectEventBatch([mkStart('c-nb', 'touch /etc/hosts'), mkResult('c-nb', plainFail)])).toBeNull();
    const unsandboxedFail = 'exit_code: 1\n\nsandbox: unsandboxed:测试降级\n\nerror: Operation not permitted';
    expect(inspectEventBatch([mkStart('c-ns', 'x'), mkResult('c-ns', unsandboxedFail)])).toBeNull();
  });

  it('消息行缺失（无映射）→ sessionId/workspaceId null（卡按钮降级依据）', () => {
    const sig = inspectEventBatch([mkStart('c6', 'x'), mkResult('c6', CARGO_FAIL)]);
    expect(sig?.sessionId).toBeNull();
    expect(sig?.workspaceId).toBeNull();
  });

  it('command 截断 200（超长命令预览上限）', () => {
    const longCmd = 'x'.repeat(500);
    const sig = inspectEventBatch([mkStart('c7', longCmd), mkResult('c7', CARGO_FAIL)]);
    expect(sig?.command).toHaveLength(200);
  });

  // Phase 1（设计 2026-12-26 §6.4 / §7.4）：受保护配置从「不可授权」改为可审批——
  // 主进程迟到兜底与子进程收尾共用单一分类器，受保护条目不再被 protectedOnly 剔除；
  // 目标为条目自身（不归并 HOME）。错误行自带的 /bin/bash 是壳前缀、不当作目标。
  it('只含受保护配置 .zshrc 的失败结果 → 可审批信号（target 为条目自身 exact）', () => {
    const stderrLine = `/bin/bash: ${path.join(HOME, '.zshrc')}: Operation not permitted`;
    const resultText = (tail: string): string =>
      `exit_code: 1\n\nsandbox: seatbelt/net-on\n\nstderr:\n${stderrLine}${tail}`;
    const sig = inspectEventBatch([mkStart('c-au1', 'true >> ~/.zshrc'), mkResult('c-au1', resultText(''))]);
    expect(sig).not.toBeNull();
    expect(sig?.dirs).toEqual([path.join(HOME, '.zshrc')]);
    // 子进程收尾的实际形态：结果尾部已附硬/等待提示（提示文本本身不扰动兜底链的判定）
    const sig2 = inspectEventBatch([mkStart('c-au2', 'true >> ~/.zshrc'), mkResult('c-au2', resultText(`\n\n${HARD_GENERIC_HINT}`))]);
    expect(sig2?.dirs).toEqual([path.join(HOME, '.zshrc')]);
  });

  it('受保护配置与普通路径混合 → 两个目标都在可审批集合（受保护不再被剔除，不归并 HOME）', () => {
    const result = [
      'exit_code: 1',
      '',
      'sandbox: seatbelt/net-on',
      '',
      'stderr:',
      `/bin/bash: ${path.join(HOME, '.zshrc')}: Operation not permitted`,
      `cp: ${path.join(HOME, '.cargo')}/registry/a: Operation not permitted`,
    ].join('\n');
    const sig = inspectEventBatch([mkStart('c-au3', 'cp x ~/.cargo/registry/a'), mkResult('c-au3', result)]);
    expect(sig?.dirs).toEqual([path.join(HOME, '.zshrc'), path.join(HOME, '.cargo')]);
  });

  it('LaunchAgents 目录形态 → 可审批（target 为条目自身子树，条目自身而非 ~/Library）', () => {
    const result = [
      'exit_code: 1',
      '',
      'sandbox: seatbelt/net-on',
      '',
      'stderr:',
      `mkdir: ${path.join(HOME, 'Library', 'LaunchAgents', 'x.plist')}: Operation not permitted`,
    ].join('\n');
    const sig = inspectEventBatch([mkStart('c-au5', 'mkdir -p ~/Library/LaunchAgents'), mkResult('c-au5', result)]);
    expect(sig?.dirs).toEqual([path.join(HOME, 'Library', 'LaunchAgents')]);
  });

  it('D1 非写拒绝（ps / kill）与硬边界（~/.ssh）失败结果不产出授权信号（两种上报链）', () => {
    const mk = (callId: string, stderr: string, resultTail = ''): MessageEventRow[] => [
      mkStart(callId, 'ps aux'),
      mkResult(callId, `exit_code: 1\n\nsandbox: seatbelt/net-on\n\nstderr:\n${stderr}${resultTail}`),
    ];
    expect(inspectEventBatch(mk('c-d1-ps', '/bin/bash: /bin/ps: Operation not permitted'))).toBeNull();
    expect(inspectEventBatch(mk('c-d1-kill', '/bin/bash: line 0: kill: (1) - Operation not permitted'))).toBeNull();
    expect(inspectEventBatch(mk('c-hard', `${path.join(HOME, '.ssh', 'config')}: Operation not permitted`))).toBeNull();
    // childMsg 新形态（带分类上下文）同样不产信号
    mockSend.mockClear();
    for (const stderr of ['/bin/bash: /bin/ps: Operation not permitted', `${path.join(HOME, '.ssh', 'config')}: Operation not permitted`]) {
      expect(writeBlockedFromChildMsg({
        type: 'write-blocked-report', streamSessionId: 'ss-new-d1', workspaceId: 'ws-t11', dirs: [], command: 'x',
        tag: 'seatbelt/net-on', stderr, stdout: '',
      })).toBe(true);
    }
    expect(mockSend).not.toHaveBeenCalled();
    expect(writeBlockedFromChildMsg({
      type: 'write-blocked-report', streamSessionId: 'ss-new-hard', workspaceId: 'ws-t11', dirs: ['/x'], command: 'x',
      denial: 'hard',
    })).toBe(true);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('该流上已有统一权限服务在途申请（hasPendingPermissionForStream）→ 两种上报链均跳过（不重复插行 / 弹卡）', () => {
    setPermissionPendingHooks({
      list: () => [],
      grant: () => {},
      deny: () => {},
      hasPending: (streamId) => streamId === 'ss-pending',
    });
    try {
      mockSend.mockClear();
      const stderrLine = `/bin/bash: ${path.join(HOME, '.zshrc')}: Operation not permitted`;
      const result = `exit_code: 1\n\nsandbox: seatbelt/net-on\n\nstderr:\n${stderrLine}`;
      getDb()
        .prepare(
          'INSERT INTO messages (id, session_id, sender, event_type, body, stream_session_id, workspace_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .run('m-pending', 's-pending', 'agent-x', 'message', '', 'ss-pending', 'ws-pending', Date.now(), Date.now());
      expect(inspectEventBatch([mkStart('c-pend', 'true >> ~/.zshrc'), mkResult('c-pend', result)].map((e) => ({ ...e, messageId: 'm-pending' })))).toBeNull();
      expect(writeBlockedFromChildMsg({
        type: 'write-blocked-report', streamSessionId: 'ss-pending', workspaceId: 'ws-pending',
        dirs: [path.join(HOME, '.zshrc')], command: 'true >> ~/.zshrc',
      })).toBe(true);
      expect(mockSend).not.toHaveBeenCalled();
      expect(listPendingWriteBlocked('s-pending')).toHaveLength(0);
    } finally {
      setPermissionPendingHooks(null);
    }
  });

  // 残留修复 R2（2026-12-22）：对自启动条目的祖先目录自身的操作被内核拒绝（祖先 literal deny，整分支评审修复波
  // A1），报错行给的是祖先路径（~/.config、~）。修前迟到兜底把它当普通越界——整台电脑写域下也推上来一张
  // ~/.config 或 ~ 的卡（用户放行后 allow 排在 literal deny 之前、仍 EPERM，放不开）。三种报错行是真实 seatbelt
  // 下的原样（fix-wave-evidence/r2-probe-before.log）。语料只用 home 的字符串拼出，不碰盘。
  it('只含祖先路径的失败结果不产出授权信号（mkdir / xattr / cp utimensat 三种报错行）', () => {
    const ancestor = path.join(HOME, '.config');
    const stderrLines = [
      `mkdir: ${ancestor}: Operation not permitted`,
      `xattr: [Errno 1] Operation not permitted: '${ancestor}'`,
      `cp: utimensat: ${HOME}/.: Operation not permitted`, // 真实形态：`.` 是独立的路径段（cp -Rp src/. ~/）
    ];
    stderrLines.forEach((stderrLine, i) => {
      const resultText = (tail: string): string =>
        `exit_code: 1\n\nsandbox: seatbelt/net-on\n\nstderr:\n${stderrLine}${tail}`;
      expect(inspectEventBatch([mkStart(`c-au6-${i}`, 'mkdir ~/.config'), mkResult(`c-au6-${i}`, resultText(''))]), stderrLine).toBeNull();
      // 子进程收尾的实际形态：结果尾部已附固定提示（提示文本本身不扰动兜底链的判定）
      expect(inspectEventBatch([mkStart(`c-au7-${i}`, 'mkdir ~/.config'), mkResult(`c-au7-${i}`, resultText(`\n\n${HARD_GENERIC_HINT}`))]), stderrLine).toBeNull();
    });
  });

  it('祖先路径混有普通路径 → 硬边界优先（hard-forbidden 不产信号，不弹卡）', () => {
    const result = [
      'exit_code: 1',
      '',
      'sandbox: seatbelt/net-on',
      '',
      'stderr:',
      `mkdir: ${path.join(HOME, '.config')}: Operation not permitted`,
      `cp: ${path.join(HOME, '.cargo')}/registry/a: Operation not permitted`,
    ].join('\n');
    expect(inspectEventBatch([mkStart('c-au8', 'mkdir -p ~/.config && cp x ~/.cargo/registry/a'), mkResult('c-au8', result)])).toBeNull();
  });
});


// ═══ 子进程上报消费（spec §12——等待开始即弹卡的主信号）═══
describe('writeBlockedFromChildMsg（spec §12）', () => {
  it('合法载荷 → 解析 sessionId（roll 语义）并推 sandbox:writeBlocked', () => {
    getDb()
      .prepare(
        'INSERT INTO messages (id, session_id, sender, event_type, body, stream_session_id, workspace_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run('m-rep', 's-rep', 'agent-x', 'message', '', 'ss-rep#roll1', 'w-rep', Date.now(), Date.now());
    mockSend.mockClear();
    const consumed = writeBlockedFromChildMsg({
      type: 'write-blocked-report',
      streamSessionId: 'ss-rep',
      workspaceId: 'w-rep',
      dirs: [path.join(os.homedir(), '.cargo')],
      command: 'cargo build',
    });
    expect(consumed).toBe(true);
    expect(mockSend).toHaveBeenCalledWith('sandbox:writeBlocked', {
      sessionId: 's-rep',
      workspaceId: 'w-rep',
      dirs: [path.join(os.homedir(), '.cargo')],
      command: 'cargo build',
      // F4 来源标注三件套（sender `agent-x` 无 -XXXXXX 后缀 → slug 'x'；会话行缺失 → title null）
      streamSessionId: 'ss-rep',
      sourceAgentName: 'x',
      sessionTitle: null,
    });
  });

  it('形状不符 → 返回 false（消息落回其他分支）；无窗口静默不抛', () => {
    expect(writeBlockedFromChildMsg({ type: 'other' })).toBe(false);
    expect(writeBlockedFromChildMsg('not-an-object')).toBe(false);
    expect(writeBlockedFromChildMsg({ type: 'write-blocked-report', dirs: 42 })).toBe(false);
  });
});

// === F4（2026-10-14 后台链授权卡死配套）：载荷来源标注三件套 ===
// streamSessionId / sourceAgentName / sessionTitle——两条上报链同源解析，
// 卡片与在途面板据此指明「谁在哪条流等授权」。
describe('writeBlockedFromChildMsg 载荷来源标注（F4）', () => {
  it('推送载荷带 streamSessionId + sender 提取的 agent 名 + 会话标题', () => {
    // seed：会话 + 子 agent 消息行（sender agent-<slug>-<rand> 形态）
    const db = getDb();
    db.prepare(
      `INSERT INTO workspaces (id, name, directory_path, owner_id)
       VALUES ('ws-1', 'dape', '/ws/dape', 'u-test')`,
    ).run();
    db.prepare(
      `INSERT INTO sessions (id, workspace_id, title, title_auto, kind, created_at, updated_at)
       VALUES ('s-f4', 'ws-1', '团队功能与分工介绍', 0, 'chat', 1, 1)`,
    ).run();
    db.prepare(
      `INSERT INTO messages (id, session_id, sender, event_type, body, stream_session_id, status, source, created_at, updated_at)
       VALUES ('m-f4-sub', 's-f4', 'agent-coder-66XMEw', 'm.room.message', '', 'ss-f4-sub', 'streaming', 'local', 1, 1)`,
    ).run();

    mockSend.mockClear();
    const handled = writeBlockedFromChildMsg({
      type: 'write-blocked-report',
      streamSessionId: 'ss-f4-sub',
      workspaceId: 'ws-1',
      dirs: ['/ws/out'],
      command: 'mkdir -p out',
    });
    expect(handled).toBe(true);
    expect(mockSend).toHaveBeenCalledTimes(1);
    const payload = mockSend.mock.calls[0]![1] as Record<string, unknown>;
    expect(payload.streamSessionId).toBe('ss-f4-sub');
    expect(payload.sourceAgentName).toBe('coder');
    expect(payload.sessionTitle).toBe('团队功能与分工介绍');
  });

  it('流查无消息行 → 三件套降级 null（不抛错不阻断推送）', () => {
    mockSend.mockClear();
    writeBlockedFromChildMsg({
      type: 'write-blocked-report',
      streamSessionId: 'ss-ghost',
      workspaceId: 'ws-1',
      dirs: ['/x'],
      command: 'true',
    });
    const payload = mockSend.mock.calls[0]![1] as Record<string, unknown>;
    expect(payload.streamSessionId).toBe('ss-ghost');
    expect(payload.sourceAgentName).toBeNull();
    expect(payload.sessionTitle).toBeNull();
  });
});

// === 2026-10-15 会话验收 P1-1 回归锁：子链行（parent_stream_session_id 非 NULL）
// 的归属解析——旧 getLatestMessageByStreamSessionId 的 parent IS NULL 过滤对子链流
// 恒 null（会话允许禁用 + 来源标注丢失），resolveStreamContext 换 resolveStreamOwner
// 后四件套全解出。
describe('writeBlockedFromChildMsg 子链行归属解析（P1-1）', () => {
  function seedSubChainRow(): void {
    const db = getDb();
    db.prepare(
      `INSERT INTO workspaces (id, name, directory_path, owner_id)
       VALUES ('ws-p11', 'ws-p11', '/ws/p11', 'u-test')`,
    ).run();
    db.prepare(
      `INSERT INTO sessions (id, workspace_id, title, title_auto, kind, created_at, updated_at)
       VALUES ('s-p11', 'ws-p11', '团队协作创建问候文件', 0, 'chat', 1, 1)`,
    ).run();
    // 子链行形态（DB 实测）：parent_stream_session_id = PM 流 id（非 NULL）——
    // 旧解析的排除条件正中此行
    db.prepare(
      `INSERT INTO messages (id, session_id, sender, event_type, body, stream_session_id, parent_stream_session_id, workspace_id, status, source, created_at, updated_at)
       VALUES ('m-p11-sub', 's-p11', 'agent-general-assistant-Bu1uQw', 'm.room.message', '', 'ss-p11-sub', 'ss-p11-pm', 'ws-p11', 'streaming', 'local', 1, 1)`,
    ).run();
  }

  it('子链上报 → sessionId 非 null（会话允许可用）+ workspace 兜底解出 + 来源标注', () => {
    seedSubChainRow();
    mockSend.mockClear();
    const handled = writeBlockedFromChildMsg({
      type: 'write-blocked-report',
      streamSessionId: 'ss-p11-sub',
      // 子进程载荷缺 workspaceId（历史形态）→ 解析链兜底 ws-p11
      dirs: ['/private/tmp/momo-out'],
      command: 'write_file /tmp/momo-out/x.txt',
    });
    expect(handled).toBe(true);
    const payload = mockSend.mock.calls[0]![1] as Record<string, unknown>;
    expect(payload.sessionId).toBe('s-p11');
    expect(payload.workspaceId).toBe('ws-p11');
    expect(payload.sourceAgentName).toBe('general-assistant');
    expect(payload.sessionTitle).toBe('团队协作创建问候文件');
  });

  it('inspectEventBatch 迟到兜底链：子链 tool_call_result → sessionId 同样解出', () => {
    seedSubChainRow();
    // 事件行挂子链消息 id（真实时序：tool_call_result 落子链流的 messageId）
    const mkSubStart = mkStart('c-p11', 'write_file /tmp/momo-out/x.txt');
    const mkSubResult = mkResult('c-p11', CARGO_FAIL);
    const sig = inspectEventBatch([mkSubStart, mkSubResult].map((e) => ({
      ...e,
      messageId: 'm-p11-sub',
    })));
    expect(sig?.sessionId).toBe('s-p11');
    expect(sig?.sourceAgentName).toBe('general-assistant');
  });
});

// === M2.1 T11 L1b：未决写授权登记（主进程真源——委派执行器 sessionWaiting 消费）。
// 两条上报链（childMsg 等待即报 / inspectEventBatch 迟到兜底）都登记；
// grantWrite / denyWrite 处置清除（dirs 相交匹配）；15min TTL 惰性过期
// （renderer write-grant.store F3 同款语义——covered 轮询路径主进程不可观测，TTL 兜底）。
describe('未决写授权登记（T11 sessionWaiting 真源）', () => {
  function seedWaitingSession(sessionId: string, streamId: string, messageId = 'm-t11'): void {
    const db = getDb();
    db.prepare(
      `INSERT INTO workspaces (id, name, directory_path, owner_id)
       VALUES ('ws-t11', 't11', '/ws/t11', 'u-test')`,
    ).run();
    db.prepare(
      `INSERT INTO sessions (id, workspace_id, title, title_auto, kind, created_at, updated_at)
       VALUES (?, 'ws-t11', '委派任务会话', 0, 'chat', 1, 1)`,
    ).run(sessionId);
    db.prepare(
      `INSERT INTO messages (id, session_id, sender, event_type, body, stream_session_id, status, source, created_at, updated_at)
       VALUES (?, ?, 'agent-coder-66XMEw', 'm.room.message', '', ?, 'streaming', 'local', 1, 1)`,
    ).run(messageId, sessionId, streamId);
  }

  it('childMsg 上报即登记：listPendingWriteBlocked(sessionId) 命中（command/dirs/来源完整）', () => {
    seedWaitingSession('s-w1', 'ss-w1');
    writeBlockedFromChildMsg({
      type: 'write-blocked-report',
      streamSessionId: 'ss-w1',
      workspaceId: 'ws-t11',
      dirs: ['/ws/t11/out'],
      command: 'mkdir -p out',
    });
    const pending = listPendingWriteBlocked('s-w1');
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ command: 'mkdir -p out', dirs: ['/ws/t11/out'], sourceAgentName: 'coder' });
    // 归属不到会话的查询不命中（跨会话隔离）
    expect(listPendingWriteBlocked('s-other')).toHaveLength(0);
  });

  it('inspectEventBatch 迟到兜底链同样登记', () => {
    seedWaitingSession('s-w2', 'ss-w2', 'm-t11-w2');
    const start = mkStart('c-w2', 'cargo build');
    const result = mkResult('c-w2', CARGO_FAIL);
    inspectEventBatch([start, result].map((e) => ({ ...e, messageId: 'm-t11-w2' })));
    const pending = listPendingWriteBlocked('s-w2');
    expect(pending).toHaveLength(1);
    expect(pending[0]!.command).toBe('cargo build');
  });

  it('grantWrite 处置清除：session scope + dirs 相交命中；scope/键不符或目录不相交不清', () => {
    seedWaitingSession('s-w3', 'ss-w3');
    writeBlockedFromChildMsg({
      type: 'write-blocked-report', streamSessionId: 'ss-w3', workspaceId: 'ws-t11',
      dirs: ['/ws/t11/a', '/ws/t11/b'], command: 'x',
    });
    // scope 键不符（别的会话）→ 不清
    clearPendingOnGrant('session', 's-other', ['/ws/t11/a']);
    expect(listPendingWriteBlocked('s-w3')).toHaveLength(1);
    // 目录不相交 → 不清（同会话另一张卡的场景）
    clearPendingOnGrant('session', 's-w3', ['/ws/t11/c']);
    expect(listPendingWriteBlocked('s-w3')).toHaveLength(1);
    // workspace scope 命中 + 目录相交 → 清
    clearPendingOnGrant('workspace', 'ws-t11', ['/ws/t11/b']);
    expect(listPendingWriteBlocked('s-w3')).toHaveLength(0);
  });

  it('denyWrite 处置清除：sessionId 匹配 + dirs 相交；sessionId null 时按目录全局匹配', () => {
    seedWaitingSession('s-w4', 'ss-w4');
    writeBlockedFromChildMsg({
      type: 'write-blocked-report', streamSessionId: 'ss-w4', workspaceId: 'ws-t11',
      dirs: ['/ws/t11/d'], command: 'y',
    });
    clearPendingOnDeny('s-w4', ['/unrelated']);
    expect(listPendingWriteBlocked('s-w4')).toHaveLength(1);
    clearPendingOnDeny('s-w4', ['/ws/t11/d']);
    expect(listPendingWriteBlocked('s-w4')).toHaveLength(0);

    // sessionId null（未归属卡拒绝）→ 目录相交即清
    writeBlockedFromChildMsg({
      type: 'write-blocked-report', streamSessionId: 'ss-w5', workspaceId: 'ws-t11',
      dirs: ['/ws/t11/e'], command: 'z',
    });
    clearPendingOnDeny(null, ['/ws/t11/e']);
    expect(listPendingWriteBlocked('s-w4')).toHaveLength(0);
  });

  // P2-2（T11 评审）：deny 无目录信息（dirs=[]）= 全清意图——旧实现的相交匹配
  // 对空 dirs 恒 false，拒绝后 pending 滞留 → sessionWaiting 永假阳。
  it('P2-2：denyWrite dirs=[]（空=全清意图）→ 清该会话全部 pending；他会话残留不误清', () => {
    seedWaitingSession('s-w7', 'ss-w7');
    // 同会话第二张卡 + 邻会话一张卡（多行流归属——seedWaitingSession 每会话一行）
    getDb()
      .prepare(
        `INSERT INTO messages (id, session_id, sender, event_type, body, stream_session_id, status, source, created_at, updated_at)
         VALUES ('m-w7b', 's-w7', 'agent-coder-66XMEw', 'm.room.message', '', 'ss-w7b', 'streaming', 'local', 1, 1)`,
      )
      .run();
    getDb()
      .prepare(
        `INSERT INTO messages (id, session_id, sender, event_type, body, stream_session_id, status, source, created_at, updated_at)
         VALUES ('m-w8', 's-w8', 'agent-coder-66XMEw', 'm.room.message', '', 'ss-w8', 'streaming', 'local', 1, 1)`,
      )
      .run();
    writeBlockedFromChildMsg({ type: 'write-blocked-report', streamSessionId: 'ss-w7', workspaceId: 'ws-t11', dirs: ['/ws/t11/a'], command: 'a' });
    writeBlockedFromChildMsg({ type: 'write-blocked-report', streamSessionId: 'ss-w7b', workspaceId: 'ws-t11', dirs: ['/ws/t11/b'], command: 'b' });
    writeBlockedFromChildMsg({ type: 'write-blocked-report', streamSessionId: 'ss-w8', workspaceId: 'ws-t11', dirs: ['/ws/t11/c'], command: 'c' });
    expect(listPendingWriteBlocked('s-w7')).toHaveLength(2);
    expect(listPendingWriteBlocked('s-w8')).toHaveLength(1);

    clearPendingOnDeny('s-w7', []); // 空 dirs：整会话拒绝（无目录信息可用）
    expect(listPendingWriteBlocked('s-w7')).toHaveLength(0);
    expect(listPendingWriteBlocked('s-w8')).toHaveLength(1); // 邻会话不误清
  });

  it('P2-2：dirs 非数组（防御——未经 IPC 校验的直接调用/畸形载荷）→ 同全清', () => {
    seedWaitingSession('s-w9', 'ss-w9');
    writeBlockedFromChildMsg({
      type: 'write-blocked-report', streamSessionId: 'ss-w9', workspaceId: 'ws-t11',
      dirs: ['/ws/t11/f'], command: 'w',
    });
    expect(listPendingWriteBlocked('s-w9')).toHaveLength(1);
    clearPendingOnDeny('s-w9', undefined as unknown as string[]);
    expect(listPendingWriteBlocked('s-w9')).toHaveLength(0);
  });

  it('15min TTL 惰性过期（查询时清扫超期条目）', () => {
    vi.useFakeTimers();
    try {
      seedWaitingSession('s-w6', 'ss-w6');
      writeBlockedFromChildMsg({
        type: 'write-blocked-report', streamSessionId: 'ss-w6', workspaceId: 'ws-t11',
        dirs: ['/ws/t11/f'], command: 'w',
      });
      expect(listPendingWriteBlocked('s-w6')).toHaveLength(1);
      vi.advanceTimersByTime(15 * 60 * 1000 + 1);
      expect(listPendingWriteBlocked('s-w6')).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

// ═══ M2.2 P2-1：readonly 档即时拒 ═══
// 2026-10-26 降级裁定（readonly 行为约束仅由任务书约束段承载）的部分翻转：
// readonly 会话的越界写工具调用不再走授权卡等待/HITL 超时链——两条上报链
// （childMsg 等待即报 / inspectEventBatch 迟到兜底）命中即广播 denied 解除
// 子进程等待 + 登记 denial 事件（delegation-runner 消费为 kind='denied' 拍）；
// 未越界的 workspace 内写不受授权门控，仍由约束段承载。
describe('readonly 即时拒（M2.2 P2-1）', () => {
  beforeEach(() => {
    mockBroadcastDeny.mockClear();
    mockSend.mockClear();
  });

  /** readonly 用例的会话种子（T11 seedWaitingSession 同款——该 helper 作用域在别的 describe 内） */
  function seedRoSession(sessionId: string, streamId: string): void {
    const db = getDb();
    db.prepare(
      `INSERT INTO workspaces (id, name, directory_path, owner_id)
       VALUES ('ws-t11', 't11', '/ws/t11', 'u-test')`,
    ).run();
    db.prepare(
      `INSERT INTO sessions (id, workspace_id, title, title_auto, kind, created_at, updated_at)
       VALUES (?, 'ws-t11', '只读委派会话', 0, 'chat', 1, 1)`,
    ).run(sessionId);
    db.prepare(
      `INSERT INTO messages (id, session_id, sender, event_type, body, stream_session_id, status, source, created_at, updated_at)
       VALUES (?, ?, 'agent-coder-66XMEw', 'm.room.message', '', ?, 'streaming', 'local', 1, 1)`,
    ).run(`m-${sessionId}`, sessionId, streamId);
  }

  it('P2-1a. readonly 会话写工具上报 → 即时 deny：不弹卡/不登记 pending/broadcast 同 dirs/denial 事件可消费', () => {
    seedRoSession('s-ro1', 'ss-ro1');
    markSessionReadonly('s-ro1', true);
    expect(isReadonlySession('s-ro1')).toBe(true);

    const consumed = writeBlockedFromChildMsg({
      type: 'write-blocked-report', streamSessionId: 'ss-ro1', workspaceId: 'ws-t11',
      dirs: ['/ws/t11/out.txt'], command: 'bash git push origin main',
    });

    expect(consumed).toBe(true);
    expect(mockSend).not.toHaveBeenCalled();
    expect(listPendingWriteBlocked('s-ro1')).toHaveLength(0);
    expect(mockBroadcastDeny).toHaveBeenCalledWith(['/ws/t11/out.txt']);
    const denials = consumeReadonlyDenied('s-ro1');
    expect(denials).toHaveLength(1);
    expect(denials[0]).toContain('只读档位即时拒绝');
    expect(denials[0]).toContain('bash git push origin main');
    expect(consumeReadonlyDenied('s-ro1')).toHaveLength(0);
  });

  it('P2-1b. readonly 会话读类工具照常：本漏斗只拦写（读事件零 deny/零卡/零登记）', () => {
    seedRoSession('s-ro2', 'ss-ro2');
    markSessionReadonly('s-ro2', true);

    expect(inspectEventBatch([mkResult('c-ro', 'read 42 lines, done')])).toBeNull();
    expect(writeBlockedFromChildMsg({ type: 'progress-report', streamSessionId: 'ss-ro2' })).toBe(false);

    expect(mockBroadcastDeny).not.toHaveBeenCalled();
    expect(mockSend).not.toHaveBeenCalled();
    expect(consumeReadonlyDenied('s-ro2')).toHaveLength(0);
  });

  it('P2-1c. 非 readonly 会话不受影响：写上报照常弹卡+登记 pending，零 broadcast', () => {
    seedRoSession('s-ro3', 'ss-ro3');
    expect(isReadonlySession('s-ro3')).toBe(false);

    const consumed = writeBlockedFromChildMsg({
      type: 'write-blocked-report', streamSessionId: 'ss-ro3', workspaceId: 'ws-t11',
      dirs: ['/ws/t11/f'], command: 'cargo build',
    });

    expect(consumed).toBe(true);
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(listPendingWriteBlocked('s-ro3')).toHaveLength(1);
    expect(mockBroadcastDeny).not.toHaveBeenCalled();
    expect(consumeReadonlyDenied('s-ro3')).toHaveLength(0);
  });

  it('P2-1d. inspectEventBatch 迟到兜底链同款即时拒：返回 null（stream-relay 不推卡）+ broadcast + denial 事件', () => {
    getDb()
      .prepare(
        'INSERT INTO messages (id, session_id, sender, event_type, body, stream_session_id, workspace_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run('m-1', 's-ro4', 'agent-x', 'message', '', 'ss-ro4', 'w-ro4', Date.now(), Date.now());
    markSessionReadonly('s-ro4', true);

    const sig = inspectEventBatch([mkStart('c-ro4', 'git push --force'), mkResult('c-ro4', CARGO_FAIL)]);

    expect(sig).toBeNull();
    expect(mockSend).not.toHaveBeenCalled();
    expect(mockBroadcastDeny).toHaveBeenCalled();
    const denials = consumeReadonlyDenied('s-ro4');
    expect(denials).toHaveLength(1);
    expect(denials[0]).toContain('只读档位即时拒绝');
    expect(denials[0]).toContain('git push --force');
  });

  it('P2-1e. 标记可翻转：markSessionReadonly(false) → 恢复弹卡等待语义', () => {
    seedRoSession('s-ro5', 'ss-ro5');
    markSessionReadonly('s-ro5', true);
    markSessionReadonly('s-ro5', false);

    writeBlockedFromChildMsg({
      type: 'write-blocked-report', streamSessionId: 'ss-ro5', workspaceId: 'ws-t11',
      dirs: ['/x'], command: 'w',
    });

    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(mockBroadcastDeny).not.toHaveBeenCalled();
  });
});
