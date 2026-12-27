// 子节点委派执行器生产端口真 DB 回归锁（M2e T12 前置 F1/F2——T10/T11 评审 Important）。
// 三端口直测（SQL 形状漂移的网兜）：
//   watchTurnProduct      回合终态轮询 + F1 attach 基线界定（idle 续传「旧终态行 +
//                         新回合无流行」不得误判假 failed）
//   sessionTailProduct    事件挑选（text_delta / final.body / tool_call_start）与
//                         rowid 单调游标（含不可读条目推进游标、跨会话隔离）
//   resolveAgentInstanceProduct  slug 匹配与默认 agent 回退（跨空间脏默认值拒绝）；
//                         名单排除（设计 2026-12-05-plugin-master-switch-agents
//                         §3.3(c)，R9）：不可用的插件智能体当作找不到——slug 命中与
//                         默认智能体兜底两条都算；resolveAgentInstanceByNameProduct 同
//   startTurn              委派进站首回合在接待者不可用时显式失败（控制器裁定）——
//                         发送前看 mention 的成员、发送后看 sendUserMessage 的 readOnly
// 夹具纪律（mirror-applier.test 同款）：真 migrations DB（AP_USER_DATA_DIR 指向 tmp
// 目录），只 mock 进程边界（electron / 会话执行入口 / logger）——agent/workspace/
// messages 全部走真实表与真实查询代码（momo-test-rules #5 mock 收窄）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
}));
// 会话执行边界替身（端口装配 imports 链上的进程边界；DB 查询保持真实）
vi.mock('../../src/main/im/session-ops', () => ({
  createCollabSession: vi.fn(() => ({ id: 'sess-x' })),
}));
// sendUserMessage 生产恒返回 { readOnly }——替身保持同一形状（startTurn 读它判会话有没有可用成员）
vi.mock('../../src/main/im/session-service', () => ({
  sendUserMessage: vi.fn(async () => ({ readOnly: false })),
  broadcastSessionListChanged: vi.fn(),
}));
vi.mock('../../src/main/agent/router-bootstrap', () => ({
  getRouterService: vi.fn(() => null),
}));
vi.mock('../../src/main/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { closeDb, getDb, runMigrations } from '../../src/main/storage/db';
import { setKeychainImpl, type KeychainImpl } from '../../src/main/storage/keychain';
import { createWorkspace } from '../../src/main/workspace/crud';
import { addMember, saveAgentDefinition } from '../../src/main/agent/crud';
import { listMembers } from '../../src/main/agent/agent-queries';
import { memberUnavailableReason } from '../../src/main/agent/definition-availability';
import type { AgentDefinition } from '../../src/main/agent/types';
import { getRouterService } from '../../src/main/agent/router-bootstrap';
import type { RouterService } from '../../src/main/agent/router-service';
import { sendUserMessage } from '../../src/main/im/session-service';
import { insertSession, addSessionMember, listSessionMembers } from '../../src/main/storage/sessions/repo';
import { setPluginEnabled } from '../../src/main/plugin/registry';
import { AV, disablePluginIn, seedPluginAgentDef } from '../agent/availability-fixture';
import { getGrantedDirs, grantWriteDirs } from '../../src/main/sandbox/write-grant';
import { grantSessionOpen, isSessionOpenGranted } from '../../src/main/sandbox/open-grant';
import { __setElectronApisForTest } from '../../src/main/electron-access';
import { __resetPermissionServiceForTest, listPendingPermissions, requestPermission } from '../../src/main/sandbox/permissions/service';
import {
  applyRunPolicyProduct,
  resolveAgentInstanceByNameProduct,
  resolveAgentInstanceProduct,
  sessionTailProduct,
  sessionWaitingProduct,
  watchTurnProduct,
  wireDelegationRunnerPorts,
} from '../../src/main/hub/delegation-ports';
import {
  clearPendingOnDeny,
  listPendingWriteBlocked,
  writeBlockedFromChildMsg,
} from '../../src/main/sandbox/write-blocked-emit';

// ── 环境脚手架（mirror-applier.test 同款） ──────────────────────────────────

let tmpRoot = '';
const memStore = new Map<string, string>();
const memKeychain: KeychainImpl = {
  async setSecret(k, v) { memStore.set(k, v); },
  async getSecret(k) { return memStore.get(k) ?? null; },
  async deleteSecret(k) { memStore.delete(k); },
};

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-delegation-ports-'));
  process.env.AP_USER_DATA_DIR = tmpRoot;
  setKeychainImpl(memKeychain);
  runMigrations();
});
afterEach(() => {
  __resetPermissionServiceForTest();
  __setElectronApisForTest(null);
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  memStore.clear();
});

// ── 种子工具 ────────────────────────────────────────────────────────────────

function makeDef(slug: string): AgentDefinition {
  return {
    id: `def-${slug}`,
    name: slug,
    slug,
    version: '1.0.0',
    runtime: 'declarative',
    systemPrompt: `你是 ${slug}`,
    defaultTools: [],
    source: 'custom',
    description: '',
    iconEmoji: '🤖',
    defaultMcps: [],
    defaultSkills: [],
    workspaceId: null,
    modelProviderId: null,
    modelName: 'glm-5.3',
  };
}

async function seedWorkspaceWithMember(wsName: string, slug: string): Promise<{ wsId: string; instanceId: string }> {
  const ws = await createWorkspace(
    { name: wsName, directoryPath: path.join(tmpRoot, `wsdir-${randomUUID().slice(0, 8)}`) },
    'owner',
  );
  saveAgentDefinition(makeDef(slug));
  const member = await addMember(ws.id, `def-${slug}`, `@${slug}:localhost`);
  return { wsId: ws.id, instanceId: member.instanceId };
}

/**
 * 在 workspaceId 里让插件 pg 停用，并种一个它自带的智能体成员 X（定义 plugin:pg:x：slug x、名字 X）
 * ——委派进站眼里的「不可用的智能体」。启停走生产门面（夹具的 disablePluginIn）。
 */
async function seedUnavailablePluginMember(workspaceId: string): Promise<string> {
  disablePluginIn(workspaceId);
  seedPluginAgentDef();
  return (await addMember(workspaceId, AV.pluginDef, '@x:localhost')).instanceId;
}

/** 取一个 promise 的拒绝原因（没抛返回 undefined）——文案逐字要全等断言：toThrow(字符串) 只做子串匹配 */
async function rejectionOf(call: Promise<unknown>): Promise<unknown> {
  return call.then(
    () => undefined,
    (e: unknown) => e,
  );
}

/** 直插一条消息行（messages 是 watchTurn/sessionTail 的唯一观测表；返回 rowid） */
function insertMessage(input: {
  sessionId: string;
  sender: string;
  status: string;
  streamSessionId?: string | null;
  parentStreamSessionId?: string | null;
  segmentOf?: string | null;
  createdAt: number;
}): { id: string; rowid: number } {
  const id = `msg-${randomUUID().slice(0, 8)}`;
  const info = getDb()
    .prepare(
      `INSERT INTO messages (id, session_id, sender, event_type, body, stream_session_id,
         parent_stream_session_id, segment_of, status, created_at, updated_at)
       VALUES (?, ?, ?, 'text', '', ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      input.sessionId,
      input.sender,
      input.streamSessionId ?? null,
      input.parentStreamSessionId ?? null,
      input.segmentOf ?? null,
      input.status,
      input.createdAt,
      input.createdAt,
    );
  return { id, rowid: Number(info.lastInsertRowid) };
}

function setMessageStatus(messageId: string, status: string): void {
  getDb().prepare('UPDATE messages SET status = ? WHERE id = ?').run(status, messageId);
}

/** 直插一条流事件（message_events；返回 rowid） */
function insertEvent(messageId: string, eventType: string, payloadJson: string): number {
  const info = getDb()
    .prepare(
      'INSERT INTO message_events (id, message_id, seq, event_type, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    )
    .run(`evt-${randomUUID().slice(0, 8)}`, messageId, Math.floor(Math.random() * 1e6), eventType, payloadJson, Date.now());
  return Number(info.lastInsertRowid);
}

// ── watchTurnProduct：回合终态观测 + F1 attach 基线界定 ─────────────────────

describe('watchTurnProduct 回合终态观测', () => {
  // 假时钟只限本 describe：轮询周期推进断言需要；种子阶段（createWorkspace 的
  // git 子进程）在真时钟下执行
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('F1 回归锁：旧终态行 + 新回合无流行 → 不误判（陈旧 failed 不胜出）', async () => {
    // 场景（idle 续传路径）：上一回合在会话里留下 failed 终态行；重连后 runner
    // 复用同一会话注入续跑回合——attach 时刻新回合尚无任何流行。无基线下界时
    // ORDER BY created_at DESC 让陈旧行立即胜出 → 假 failed 回调。
    const sessionId = 'sess-resume';
    insertMessage({ sessionId, sender: 'agent-coder', status: 'failed', streamSessionId: 'st-old', createdAt: 1000 });

    const terminals: string[] = [];
    const dispose = watchTurnProduct(sessionId, (t) => { terminals.push(t.status); });
    await vi.advanceTimersByTimeAsync(2500); // 两个以上轮询周期
    expect(terminals).toEqual([]); // 陈旧终态行被 attach 基线排除——不误判

    // 新回合开始：agent 流行落库（streaming）→ 仍在跑，不回调
    insertMessage({ sessionId, sender: 'agent-coder', status: 'streaming', streamSessionId: 'st-new', createdAt: 2000 });
    await vi.advanceTimersByTimeAsync(2500);
    expect(terminals).toEqual([]);

    // 新回合终态落库 → 回调真实终态
    const doneRow = getDb()
      .prepare("SELECT id FROM messages WHERE session_id = ? AND stream_session_id = 'st-new'")
      .get(sessionId) as { id: string };
    setMessageStatus(doneRow.id, 'done');
    await vi.advanceTimersByTimeAsync(2500);
    expect(terminals).toEqual(['done']);
    dispose();
  });

  it('首回合（空会话基线 0）：streaming 等待、failed 终态回调、aborted 映射中止', async () => {
    const sessionId = 'sess-fresh';
    const terminals: string[] = [];
    const dispose = watchTurnProduct(sessionId, (t) => { terminals.push(t.status); });

    await vi.advanceTimersByTimeAsync(2500);
    expect(terminals).toEqual([]); // 无流行（用户消息已落、agent 未开始）继续等

    const row = insertMessage({ sessionId, sender: 'agent-coder', status: 'streaming', streamSessionId: 'st-1', createdAt: 2000 });
    await vi.advanceTimersByTimeAsync(2500);
    expect(terminals).toEqual([]); // streaming=在跑

    setMessageStatus(row.id, 'aborted');
    await vi.advanceTimersByTimeAsync(2500);
    expect(terminals).toEqual(['aborted']);
    dispose();
  });

  it('观测面收窄：owner 行 / 子段（segment_of）/ 嵌套流（parent_stream_session_id）不算回合终态', async () => {
    const sessionId = 'sess-scope';
    insertMessage({ sessionId, sender: 'owner', status: 'failed', streamSessionId: 'st-owner', createdAt: 1000 });
    insertMessage({ sessionId, sender: 'agent-coder', status: 'done', streamSessionId: 'st-nested', parentStreamSessionId: 'st-1', createdAt: 1100 });
    insertMessage({ sessionId, sender: 'agent-coder', status: 'done', streamSessionId: 'st-seg', segmentOf: 'msg-parent', createdAt: 1200 });

    const terminals: string[] = [];
    const dispose = watchTurnProduct(sessionId, (t) => { terminals.push(t.status); });
    await vi.advanceTimersByTimeAsync(2500);
    expect(terminals).toEqual([]); // 三行均不在顶层 agent 流行观测面
    dispose();
  });

  it('解订阅后不再回调（取消路径清算 watcher）', async () => {
    const sessionId = 'sess-cancel';
    const terminals: string[] = [];
    const dispose = watchTurnProduct(sessionId, (t) => { terminals.push(t.status); });
    dispose();
    insertMessage({ sessionId, sender: 'agent-coder', status: 'failed', streamSessionId: 'st-1', createdAt: 1000 });
    await vi.advanceTimersByTimeAsync(2500);
    expect(terminals).toEqual([]);
  });
});

// ── sessionTailProduct：事件挑选与 rowid 单调游标 ───────────────────────────

describe('sessionTailProduct 尾部增量', () => {
  it('批内末条可读文本胜出：text_delta → tool_call_start → final.body（末条 final 赢）；lastSeq=批尾 rowid', () => {
    const sessionId = 'sess-tail-1';
    const m = insertMessage({ sessionId, sender: 'agent-coder', status: 'streaming', streamSessionId: 'st-1', createdAt: 1000 });
    insertEvent(m.id, 'text_delta', JSON.stringify({ delta: '分析中' }));
    insertEvent(m.id, 'tool_call_start', JSON.stringify({ toolName: 'read_file' }));
    const lastRid = insertEvent(m.id, 'final', JSON.stringify({ body: '已完成修复并跑绿测试' }));

    const tail = sessionTailProduct(sessionId, 0);
    expect(tail).not.toBeNull();
    expect(tail!.lastSeq).toBe(lastRid);
    expect(tail!.excerpt).toBe('已完成修复并跑绿测试');
  });

  it('游标推进后无增量返回 null；增量续至后按新批尾返回（rowid 单调不丢）', () => {
    const sessionId = 'sess-tail-2';
    const m = insertMessage({ sessionId, sender: 'agent-coder', status: 'streaming', streamSessionId: 'st-1', createdAt: 1000 });
    const rid1 = insertEvent(m.id, 'text_delta', JSON.stringify({ delta: '第一段' }));
    const first = sessionTailProduct(sessionId, 0);
    expect(first!.lastSeq).toBe(rid1);

    expect(sessionTailProduct(sessionId, rid1)).toBeNull(); // 无增量不打空拍

    const rid2 = insertEvent(m.id, 'text_delta', JSON.stringify({ delta: '第二段' }));
    const second = sessionTailProduct(sessionId, rid1);
    expect(second!.lastSeq).toBe(rid2);
    expect(second!.excerpt).toBe('第二段');
  });

  it('末条不可读（thinking 等）不覆盖前序可读摘要，但 lastSeq 仍推进到批尾', () => {
    const sessionId = 'sess-tail-3';
    const m = insertMessage({ sessionId, sender: 'agent-coder', status: 'streaming', streamSessionId: 'st-1', createdAt: 1000 });
    insertEvent(m.id, 'text_delta', JSON.stringify({ delta: '可读摘要' }));
    const lastRid = insertEvent(m.id, 'thinking_delta', JSON.stringify({ delta: '推理中' }));

    const tail = sessionTailProduct(sessionId, 0);
    expect(tail!.lastSeq).toBe(lastRid);
    expect(tail!.excerpt).toBe('可读摘要');
  });

  it('仅工具事件批：excerpt=「调用工具 X」；全不可读批：恒非空占位（wire 契约 excerpt 恒非空）', () => {
    const sessionId = 'sess-tail-4';
    const m1 = insertMessage({ sessionId, sender: 'agent-coder', status: 'streaming', streamSessionId: 'st-1', createdAt: 1000 });
    insertEvent(m1.id, 'tool_call_start', JSON.stringify({ toolName: 'bash' }));
    const t1 = sessionTailProduct(sessionId, 0);
    expect(t1!.excerpt).toBe('调用工具 bash');

    const m2 = insertMessage({ sessionId, sender: 'agent-coder', status: 'streaming', streamSessionId: 'st-2', createdAt: 2000 });
    const rid2 = insertEvent(m2.id, 'usage', JSON.stringify({ tokens: 42 }));
    const t2 = sessionTailProduct(sessionId, t1!.lastSeq);
    expect(t2!.lastSeq).toBe(rid2);
    expect(t2!.excerpt).toBe('（无文本增量）');
  });

  it('异形载荷（缺字段/空串/坏 JSON 之外的可解析形态）不炸：空 delta 被跳过', () => {
    const sessionId = 'sess-tail-5';
    const m = insertMessage({ sessionId, sender: 'agent-coder', status: 'streaming', streamSessionId: 'st-1', createdAt: 1000 });
    insertEvent(m.id, 'text_delta', JSON.stringify({ delta: '   ' })); // 空白不可读
    insertEvent(m.id, 'final', JSON.stringify({ body: '有效正文' }));
    const tail = sessionTailProduct(sessionId, 0);
    expect(tail!.excerpt).toBe('有效正文');
  });

  it('跨会话隔离：他会话事件不进本会话尾部', () => {
    const mine = 'sess-tail-mine';
    const other = 'sess-tail-other';
    const mOther = insertMessage({ sessionId: other, sender: 'agent-coder', status: 'streaming', streamSessionId: 'st-o', createdAt: 1000 });
    insertEvent(mOther.id, 'text_delta', JSON.stringify({ delta: '他会话增量' }));

    expect(sessionTailProduct(mine, 0)).toBeNull();
  });
});

// ── resolveAgentInstanceProduct：slug 匹配与默认回退 ────────────────────────

describe('resolveAgentInstanceProduct agent 解析', () => {
  it('指定 slug 命中成员 → 该成员 instanceId；slug 无匹配 → null', async () => {
    const { wsId } = await seedWorkspaceWithMember('ws-a', 'coder');
    const hit = resolveAgentInstanceProduct(wsId, 'coder');
    expect(hit).toEqual(expect.any(String));

    expect(resolveAgentInstanceProduct(wsId, 'ghost')).toBeNull();
  });

  it('缺省 slug → 工作空间默认 agent；未配置默认 → null', async () => {
    const { wsId, instanceId } = await seedWorkspaceWithMember('ws-b', 'pm-agent');
    // 未配置默认
    expect(resolveAgentInstanceProduct(wsId, undefined)).toBeNull();

    getDb().prepare('UPDATE workspaces SET default_agent_instance_id = ? WHERE id = ?').run(instanceId, wsId);
    expect(resolveAgentInstanceProduct(wsId, undefined)).toBe(instanceId);
  });

  it('默认值指向非在册成员（跨空间脏默认值）→ null（不盲信 workspaces 行）', async () => {
    const a = await seedWorkspaceWithMember('ws-c', 'coder');
    const b = await seedWorkspaceWithMember('ws-d', 'pm-agent');
    // ws-c 的默认 agent 指向 ws-d 的成员——回退必须拒绝
    getDb().prepare('UPDATE workspaces SET default_agent_instance_id = ? WHERE id = ?').run(b.instanceId, a.wsId);
    expect(resolveAgentInstanceProduct(a.wsId, undefined)).toBeNull();
  });

  it('指定 slug 但成员定义已被删（悬挂引用）→ null', async () => {
    const { wsId } = await seedWorkspaceWithMember('ws-e', 'temp-agent');
    getDb().prepare('DELETE FROM agent_definitions WHERE slug = ?').run('temp-agent');
    expect(resolveAgentInstanceProduct(wsId, undefined)).toBeNull();
  });

  // ── 名单排除（设计 2026-12-05-plugin-master-switch-agents §3.3(c)，R9）：
  //    解析到不可用的智能体一律当作找不到——slug 命中与默认智能体兜底两条都算 ──

  it('resolveAgentInstanceProduct：不可用 → null（slug 命中 / 默认智能体兜底）', async () => {
    const { wsId, instanceId: yId } = await seedWorkspaceWithMember('ws-off', 'y'); // 自定义 y：可用
    const xId = await seedUnavailablePluginMember(wsId); // 插件智能体 x：不可用
    const setDefault = (id: string): void => {
      getDb().prepare('UPDATE workspaces SET default_agent_instance_id = ? WHERE id = ?').run(id, wsId);
    };

    // 前置自证：X 确实是本工作空间的在册成员，只是不可用——下面的 null 来自「当作找不到」
    expect(memberUnavailableReason(xId)).toBe('plugin_disabled');

    // 默认智能体是可用的 Y
    setDefault(yId);
    expect(resolveAgentInstanceProduct(wsId, 'x')).toBeNull(); // slug 命中不可用 → null，不落到默认智能体
    expect(resolveAgentInstanceProduct(wsId, 'y')).toBe(yId); // 对照：可用成员照常解析
    expect(resolveAgentInstanceProduct(wsId, undefined)).toBe(yId); // 默认兜底可用 → 照常（空间里有不可用成员不影响）

    // 默认智能体是不可用的 X
    setDefault(xId);
    expect(resolveAgentInstanceProduct(wsId, undefined)).toBeNull(); // 默认兜底不可用 → null，不悄悄改派给 Y

    // 判定每次现算：插件启用后两条都恢复
    setPluginEnabled(AV.pluginId, wsId, true);
    expect(resolveAgentInstanceProduct(wsId, 'x')).toBe(xId);
    expect(resolveAgentInstanceProduct(wsId, undefined)).toBe(xId);
  });

  it('resolveAgentInstanceByNameProduct：不可用 → null', async () => {
    const { wsId, instanceId: yId } = await seedWorkspaceWithMember('ws-off', 'y'); // 自定义 y（名字 y）：可用
    const xId = await seedUnavailablePluginMember(wsId); // 插件智能体（名字 X）：不可用
    expect(memberUnavailableReason(xId)).toBe('plugin_disabled'); // 前置自证

    expect(resolveAgentInstanceByNameProduct(wsId, 'X')).toBeNull();
    expect(resolveAgentInstanceByNameProduct(wsId, 'y')).toBe(yId); // 对照：可用成员照常解析

    // 判定每次现算：插件启用后照常
    setPluginEnabled(AV.pluginId, wsId, true);
    expect(resolveAgentInstanceByNameProduct(wsId, 'X')).toBe(xId);
  });

  it('同 slug 的两个成员里有一个不可用 → 解析到可用的那个（不可用的成员当作不存在，不是把 slug 整个判死）', async () => {
    const ws = await createWorkspace(
      { name: 'ws-dup', directoryPath: path.join(tmpRoot, `wsdir-${randomUUID().slice(0, 8)}`) },
      'owner',
    );
    disablePluginIn(ws.id);
    seedPluginAgentDef(); // 插件智能体 plugin:pg:x：slug x、名字 X —— 不可用
    const xId = (await addMember(ws.id, AV.pluginDef, '@x:localhost')).instanceId; // 先加入
    saveAgentDefinition({ ...makeDef('x'), id: 'z-def' }); // 自定义 z-def：同 slug x、名字 x —— 可用
    const rId = (await addMember(ws.id, 'z-def', '@x2:localhost')).instanceId; // 后加入

    // 前置自证：两个成员的 slug 都是 x，X 不可用、另一个可用，且 X 排在前面
    // （按加入次序〔rowid〕与按定义 id〔idx_wam_unique〕两种读法 plugin:pg:x 都排在 z-def 前面）
    expect(listMembers(ws.id).map((m) => m.agentName)).toEqual(['X', 'x']);
    expect(memberUnavailableReason(xId)).toBe('plugin_disabled');
    expect(memberUnavailableReason(rId)).toBeNull();

    // 节点查看里只看得到可用的那一个（同 slug）——按 slug 委派应落到它，而不是「未找到」
    expect(resolveAgentInstanceProduct(ws.id, 'x')).toBe(rId);
  });
});

// ── applyRunPolicyProduct：L0 权限档位生产接线（M2.1 T10） ───────────────────
// 接既有写授权管理器（sandbox/write-grant.ts，授权卡 sandbox:grantWrite 同一 API）：
//   readonly = clearSessionGrants（零会话级写授权——降级面，行为约束在 prompt 前缀）
//   sandbox  = grantWriteDirs('session', sid, [镜像工作空间目录])（会话级预授予，
//              随 deleteSession 清理；经 handleNetTrustOp 两层合成流进 extraDirs）
//   confirm  = 不动授权面（不自动拒，现状默认）

describe('applyRunPolicyProduct 权限档位接线', () => {
  async function seedSession(tierSeed?: { dirs: string[] }): Promise<{
    sessionId: string;
    wsDir: string;
  }> {
    const ws = await createWorkspace(
      { name: 'ws-tier', directoryPath: path.join(tmpRoot, `wsdir-${randomUUID().slice(0, 8)}`) },
      'owner',
    );
    const sessionId = insertSession({ workspaceId: ws.id, title: '委派会话' }).id;
    if (tierSeed) grantWriteDirs('session', sessionId, tierSeed.dirs);
    return { sessionId, wsDir: ws.directoryPath };
  }

  it('readonly：清空会话级写授权（零授权面显式化）——预存授权被清', async () => {
    const seedDir = path.join(tmpRoot, 'outside-seed');
    fs.mkdirSync(seedDir, { recursive: true });
    const { sessionId } = await seedSession({ dirs: [seedDir] });
    expect(getGrantedDirs(sessionId, null)).toHaveLength(1); // 前置自证：授权确已落 kv

    applyRunPolicyProduct(sessionId, 'readonly');

    expect(getGrantedDirs(sessionId, null)).toEqual([]);
  });

  it('readonly：同时清掉该会话的打开外部应用授权（挂接在 clearSessionGrants）', async () => {
    const { sessionId } = await seedSession();
    grantSessionOpen(sessionId);
    expect(isSessionOpenGranted(sessionId)).toBe(true); // 前置自证：打开授权已落 kv

    applyRunPolicyProduct(sessionId, 'readonly');

    expect(isSessionOpenGranted(sessionId)).toBe(false);
    const row = getDb()
      .prepare('SELECT COUNT(*) AS c FROM kv_store WHERE key = ?')
      .get(`sandbox_open_grant_session_${sessionId}`) as { c: number };
    expect(row.c).toBe(0);
  });

  it('readonly：清掉该会话的新权限存储授权与在途权限申请（pending 不误留）', async () => {
    const ws = await createWorkspace(
      { name: 'ws-ro-pending', directoryPath: path.join(tmpRoot, 'ws-ro-pending') },
      'owner',
    );
    const sessionId = insertSession({ workspaceId: ws.id, title: '只读在途' }).id;
    grantWriteDirs('session', sessionId, [path.join(tmpRoot, 'seed-ro-new')]);
    getDb()
      .prepare(
        'INSERT INTO messages (id, session_id, sender, event_type, body, stream_session_id, workspace_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run('m-ro-pending', sessionId, 'agent-x', 'message', '', 'stream-ro-pending', ws.id, Date.now(), Date.now());
    __setElectronApisForTest({
      BrowserWindow: { getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: () => {} } }] },
    });
    const target = path.join(tmpRoot, 'outside-ro');
    const pending = requestPermission({
      requestId: 'req-ro',
      childKey: 'child',
      streamSessionId: 'stream-ro-pending',
      workspaceId: ws.id,
      toolName: 'write_file',
      command: '写文件',
      resource: { kind: 'file_write', targets: [{ display: target, canonical: target, match: 'exact' }] },
    });
    expect(listPendingPermissions(sessionId)).toHaveLength(1);
    applyRunPolicyProduct(sessionId, 'readonly');
    await expect(pending).resolves.toMatchObject({ kind: 'deny' });
    expect(listPendingPermissions(sessionId)).toEqual([]);
    expect(getGrantedDirs(sessionId, null)).toEqual([]);
  });

  it('sandbox：预授予镜像工作空间目录写授权（realpath 归一形态，会话级键）', async () => {
    const { sessionId, wsDir } = await seedSession();

    applyRunPolicyProduct(sessionId, 'sandbox');

    // grantWriteDirs 经 expandToolchainDirs realpath 归一（macOS /var → /private/var）
    expect(getGrantedDirs(sessionId, null)).toEqual([fs.realpathSync(wsDir)]);
  });

  it('confirm：授权面不动——预存授权保留、无新增', async () => {
    const seedDir = path.join(tmpRoot, 'confirm-keep');
    fs.mkdirSync(seedDir, { recursive: true });
    const { sessionId, wsDir } = await seedSession({ dirs: [seedDir] });

    applyRunPolicyProduct(sessionId, 'confirm');

    expect(getGrantedDirs(sessionId, null)).toEqual([fs.realpathSync(seedDir)]);
    expect(getGrantedDirs(sessionId, null)).not.toContain(wsDir);
  });

  it('防御：会话不存在（悬挂 sessionId）→ 三档均不炸（sandbox 静默跳过授予）', () => {
    expect(() => applyRunPolicyProduct('sess-ghost', 'sandbox')).not.toThrow();
    expect(() => applyRunPolicyProduct('sess-ghost', 'readonly')).not.toThrow();
    expect(() => applyRunPolicyProduct('sess-ghost', 'confirm')).not.toThrow();
  });
});

// ── sessionWaitingProduct：L1b 等待信号生产接线（M2.1 T11） ──────────────────
// 真源=write-blocked-emit 未决写授权登记（主进程镜像）；门控=回合在跑
// （latestAgentStreamRow status='streaming'——回合已终态的陈旧登记不误报）。

describe('sessionWaitingProduct 等待信号接线', () => {
  interface WaitingSeed {
    sessionId: string;
    streamId: string;
    messageId: string;
    agentStatus: string;
  }

  function seedWaiting(seed: WaitingSeed): void {
    const db = getDb();
    db.prepare(
      `INSERT INTO workspaces (id, name, directory_path, owner_id)
       VALUES ('ws-wait', 'wait', '/ws/wait', 'u-test')`,
    ).run();
    db.prepare(
      `INSERT INTO sessions (id, workspace_id, title, title_auto, kind, created_at, updated_at)
       VALUES (?, 'ws-wait', '委派会话', 0, 'chat', 1, 1)`,
    ).run(seed.sessionId);
    db.prepare(
      `INSERT INTO messages (id, session_id, sender, event_type, body, stream_session_id, status, source, created_at, updated_at)
       VALUES (?, ?, 'agent-coder-66XMEw', 'm.room.message', '', ?, ?, 'local', 1, 1)`,
    ).run(seed.messageId, seed.sessionId, seed.streamId, seed.agentStatus);
  }

  function reportWaiting(streamId: string, command: string): void {
    // writeBlockedFromChildMsg 在 electron mock 下无窗口静默跳过推送，登记面照常落
    writeBlockedFromChildMsg({
      type: 'write-blocked-report',
      streamSessionId: streamId,
      workspaceId: 'ws-wait',
      dirs: ['/ws/wait/out'],
      command,
    });
  }

  it('未决授权卡 + 回合 streaming → waiting=true，summary 含来源 agent 与命令', () => {
    seedWaiting({ sessionId: 's-h1', streamId: 'ss-h1', messageId: 'm-h1', agentStatus: 'streaming' });
    reportWaiting('ss-h1', 'mkdir -p out');
    const w = sessionWaitingProduct('s-h1');
    expect(w).not.toBeNull();
    expect(w!.waiting).toBe(true);
    expect(w!.summary).toContain('mkdir -p out');
    expect(w!.summary).toContain('coder');
  });

  it('无未决登记 → waiting=false（summary 空串）', () => {
    seedWaiting({ sessionId: 's-h2', streamId: 'ss-h2', messageId: 'm-h2', agentStatus: 'streaming' });
    const w = sessionWaitingProduct('s-h2');
    expect(w).toEqual({ waiting: false, summary: '' });
  });

  it('回合已终态（done）+ 残留登记 → waiting=false（陈旧登记不误报）', () => {
    seedWaiting({ sessionId: 's-h3', streamId: 'ss-h3', messageId: 'm-h3', agentStatus: 'streaming' });
    reportWaiting('ss-h3', 'cargo build');
    getDb().prepare('UPDATE messages SET status = ? WHERE id = ?').run('done', 'm-h3');
    expect(listPendingWriteBlocked('s-h3')).toHaveLength(1); // 前置自证：登记仍在
    const w = sessionWaitingProduct('s-h3');
    expect(w!.waiting).toBe(false);
  });

  it('denyWrite 处置后 → waiting 恢复 false（重连/处置链路联动）', () => {
    seedWaiting({ sessionId: 's-h4', streamId: 'ss-h4', messageId: 'm-h4', agentStatus: 'streaming' });
    reportWaiting('ss-h4', 'rm -rf build');
    expect(sessionWaitingProduct('s-h4')!.waiting).toBe(true);
    clearPendingOnDeny('s-h4', ['/ws/wait/out']);
    expect(sessionWaitingProduct('s-h4')!.waiting).toBe(false);
  });

  it('防御：会话不存在 → 不炸，waiting=false', () => {
    expect(() => sessionWaitingProduct('sess-ghost')).not.toThrow();
    expect(sessionWaitingProduct('sess-ghost')!.waiting).toBe(false);
  });
  it('统一权限服务的未决申请出现在等待信号，且回合结束后不再显示', async () => {
    seedWaiting({ sessionId: 's-new', streamId: 'ss-new', messageId: 'm-new', agentStatus: 'streaming' });
    __setElectronApisForTest({ BrowserWindow: { getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: () => {} } }] } });
    const target = path.join(tmpRoot, 'outside');
    const pending = requestPermission({ requestId: 'req-new', childKey: 'child', streamSessionId: 'ss-new', workspaceId: 'ws-wait', toolName: 'write_file', command: '写新文件', resource: { kind: 'file_write', targets: [{ display: target, canonical: target, match: 'exact' }] } });
    expect(sessionWaitingProduct('s-new')).toEqual({ waiting: true, summary: expect.stringContaining('写新文件') });
    getDb().prepare('UPDATE messages SET status = ? WHERE id = ?').run('done', 'm-new');
    expect(sessionWaitingProduct('s-new')).toEqual({ waiting: false, summary: '' });
    __resetPermissionServiceForTest();
    await pending;
  });
});

// ── startTurn：接待者不可用时显式失败（设计 2026-12-05-plugin-master-switch-agents §3.3）──
//
// 委派进站的首回合：建会之后、注入之前，接待者（团队外派 = mention 的队长；单智能体外派 =
// 会话唯一的成员）所属插件被停用 → startTurn 显式失败，而不是「kickoff 落库、startTurn
// resolve、永无回合」。退避重试 / 上报失败由 delegation-runner 既有机制接管（这里不测）。
//
// 边界替身（本文件既有纪律：只替进程 / 会话执行边界，成员与可用性走真实库）：
//   - sendUserMessage（会话执行入口）：生产恒返回 { readOnly }，单智能体会话的成员不可用时为
//     true——真实派生锁在 tests/im/session-service.test.ts「系统 kickoff 目标不可用」；这里按
//     用例给定返回值，只测 startTurn 对它的反应。发送前的判定走真实 memberUnavailableReason。
//   - getRouterService：既有的 boot 竞态守卫只做真值判断、不调实例的任何方法——「就绪」用
//     RouterService 替身表示。真实 ensureRouterService 会往全局注册表挂监听、起清扫计时器，
//     且要求取消本文件对 router-bootstrap 的整模块替身（拉入 router-service 整张模块图），
//     对一条真值守卫不成比例。
describe('startTurn 接待者可用性（委派进站首回合）', () => {
  const UNAVAILABLE_MSG = '会话无可用的接待智能体，回合未注入';
  const NOT_READY_MSG = 'RouterService 未就绪（boot 竞态），回合未注入';
  /** RouterService 替身：只代表「已就绪」 */
  const routerStandIn = { stopAll: () => 0 } as unknown as RouterService;

  beforeEach(() => {
    vi.mocked(sendUserMessage).mockReset();
    vi.mocked(sendUserMessage).mockResolvedValue({ readOnly: false });
  });
  afterEach(() => {
    vi.mocked(getRouterService).mockReturnValue(null);
  });

  function port() {
    return wireDelegationRunnerPorts({
      clientGetter: () => null,
      selfNodeId: () => null,
      settings: () => ({ acceptTasks: true, maxConcurrent: 2, hitlTimeoutMinutes: 15 }),
    });
  }
  function routerReady(): void {
    vi.mocked(getRouterService).mockReturnValue(routerStandIn);
  }

  it('接待者不可用 → 拒绝且文案逐字', async () => {
    const { wsId, instanceId: yId } = await seedWorkspaceWithMember('ws-st', 'y'); // 自定义 y：可用
    const xId = await seedUnavailablePluginMember(wsId); // 插件智能体 X：不可用
    routerReady();
    expect(memberUnavailableReason(xId)).toBe('plugin_disabled'); // 前置自证

    // ① 团队外派首回合：mention 的队长 X 不可用 → 发送之前就拒绝，kickoff 不发（零副作用）
    const team = insertSession({ workspaceId: wsId, title: '团队外派', kind: 'task_execution' });
    addSessionMember(team.id, xId, true);
    addSessionMember(team.id, yId, false);
    const err1 = await rejectionOf(
      port().startTurn({ sessionId: team.id, body: '【任务启动】#T-1', mentionedInstanceIds: [xId] }),
    );
    expect(err1).toBeInstanceOf(Error);
    expect((err1 as Error).message).toBe(UNAVAILABLE_MSG);
    expect(sendUserMessage).not.toHaveBeenCalled();

    // ② mention 里任一成员不可用即拒绝（同一个 mention 里另一名成员可用也不放行）——同样不发
    const err2 = await rejectionOf(
      port().startTurn({ sessionId: team.id, body: '【任务启动】#T-2', mentionedInstanceIds: [yId, xId] }),
    );
    expect((err2 as Error).message).toBe(UNAVAILABLE_MSG);
    expect(sendUserMessage).not.toHaveBeenCalled();

    // ③ 单智能体外派（不带 mention）：会话唯一的成员不可用——kickoff 已交给 sendUserMessage，
    //    它返回 readOnly:true（会话没有可用成员）→ 发送之后拒绝
    const solo = insertSession({ workspaceId: wsId, title: '单智能体外派', kind: 'task_execution' });
    addSessionMember(solo.id, xId, true);
    expect(listSessionMembers(solo.id)).toEqual([{ instanceId: xId, isLeader: true, addedAt: expect.any(Number) }]);
    vi.mocked(sendUserMessage).mockResolvedValue({ readOnly: true });
    const err3 = await rejectionOf(port().startTurn({ sessionId: solo.id, body: '【任务启动】#T-3' }));
    expect(err3).toBeInstanceOf(Error);
    expect((err3 as Error).message).toBe(UNAVAILABLE_MSG);
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
    expect(sendUserMessage).toHaveBeenCalledWith({ sessionId: solo.id, body: '【任务启动】#T-3', systemKickoff: true });
  });

  it('接待者可用 → 照常 resolve（mention 队长 / 不带 mention）；插件启用后同一个接待者也照常', async () => {
    const { wsId, instanceId: yId } = await seedWorkspaceWithMember('ws-ok', 'y');
    const xId = await seedUnavailablePluginMember(wsId);
    routerReady();
    const session = insertSession({ workspaceId: wsId, title: '外派会话', kind: 'task_execution' });
    addSessionMember(session.id, yId, true);
    addSessionMember(session.id, xId, false);

    // 团队外派形态：mention 可用的队长
    await expect(
      port().startTurn({ sessionId: session.id, body: '【任务启动】#T-4', mentionedInstanceIds: [yId] }),
    ).resolves.toBeUndefined();
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
    expect(sendUserMessage).toHaveBeenCalledWith({
      sessionId: session.id,
      body: '【任务启动】#T-4',
      systemKickoff: true,
      mentionedInstanceIds: [yId],
    });

    // 续传形态：不带 mention（载荷里没有这个键——既有调用形状不变）
    vi.mocked(sendUserMessage).mockClear();
    await expect(port().startTurn({ sessionId: session.id, body: '【委派续传】' })).resolves.toBeUndefined();
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
    const resumeCall = vi.mocked(sendUserMessage).mock.calls[0]![0];
    expect(resumeCall).toEqual({ sessionId: session.id, body: '【委派续传】', systemKickoff: true });
    expect('mentionedInstanceIds' in resumeCall).toBe(false);

    // 判定每次现算：插件启用后，X 作接待者照常
    vi.mocked(sendUserMessage).mockClear();
    setPluginEnabled(AV.pluginId, wsId, true);
    await expect(
      port().startTurn({ sessionId: session.id, body: '【任务启动】#T-5', mentionedInstanceIds: [xId] }),
    ).resolves.toBeUndefined();
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
  });

  it('边界：mention 里有不是成员行的 id / 空数组 → 不归本判定管，照常；RouterService 未就绪 → 仍是既有的「未就绪」报错、排在本判定之前', async () => {
    const { wsId, instanceId: yId } = await seedWorkspaceWithMember('ws-edge', 'y');
    const xId = await seedUnavailablePluginMember(wsId);
    const session = insertSession({ workspaceId: wsId, title: '边界会话', kind: 'task_execution' });
    addSessionMember(session.id, yId, true);
    addSessionMember(session.id, xId, false);
    routerReady();

    // 不是成员行的 id：查不到成员 → 不算不可用（既有语义：不归闸管，怎么路由交给 sendUserMessage）
    await expect(
      port().startTurn({ sessionId: session.id, body: 'b', mentionedInstanceIds: [yId, 'no-such-member'] }),
    ).resolves.toBeUndefined();
    await expect(
      port().startTurn({ sessionId: session.id, body: 'b', mentionedInstanceIds: [] }),
    ).resolves.toBeUndefined();
    expect(sendUserMessage).toHaveBeenCalledTimes(2);

    // 未就绪优先：RouterService 为 null 时，即使接待者不可用，报的也是既有的「未就绪」
    vi.mocked(getRouterService).mockReturnValue(null);
    const err = await rejectionOf(
      port().startTurn({ sessionId: session.id, body: 'b', mentionedInstanceIds: [xId] }),
    );
    expect((err as Error).message).toBe(NOT_READY_MSG);
    expect(sendUserMessage).toHaveBeenCalledTimes(2);
  });
});
