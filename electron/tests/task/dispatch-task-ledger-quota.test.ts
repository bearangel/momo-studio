// electron/tests/task/dispatch-task-ledger-quota.test.ts
//
// 派发链配额失败 = 失败并停止（2026-11-30 产品裁定 A，验收测试 1-6）：dispatch
// 账本 settle 面不再排 assigned + scheduled_at 自动续跑；一律 failRun，原因保留
// 配额信息、剥掉主 agent 专用的「发送继续」指引，不产生系统通知。
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { getTask } from '../../src/main/storage/tasks/repo';
import { insertSession } from '../../src/main/storage/sessions/repo';
import {
  ledgerInsertDispatch,
  ledgerSettleDispatch,
} from '../../src/main/agent/dispatch-task-ledger';

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-quota-ledger-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

const CHAIN = {
  taskId: 'q-chain-001',
  body: '写 index.html 游戏主页面',
  pmAssignmentId: 'inst-pm',
  subAssignmentId: 'inst-smith',
};

/** insertSession 生成 UUID 作 id——seed 后动态绑定（ledger 投影行落在该会话） */
let sessionId = '';

/** 事故同构 429 配额错误文本（双层结构），重置时间动态生成保证未来窗口 */
function quotaErrorText(resetAt: Date | null): string {
  const p = (n: number): string => String(n).padStart(2, '0');
  const fmt = (d: Date): string =>
    `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  const resetSentence = resetAt
    ? `已达到 5 小时的使用上限。您的限额将在 ${fmt(resetAt)} 重置。`
    : '已达到 5 小时的使用上限，请稍后使用。';
  return (
    '模型服务连接失败：服务繁忙（限流），请稍后重试（已自动重试 5 次）。本轮未完成，发送「继续」可从断点恢复' +
    '\n||details||\n' +
    `HTTP 429 {"error":{"code":"1308","message":"${resetSentence}"}}`
  );
}

/** 瞬时限流 429（无配额措辞）——行为必须不变（终态 failed） */
function transient429Text(): string {
  return (
    '模型服务连接失败：服务繁忙（限流），请稍后重试（已自动重试 5 次）。本轮未完成，发送「继续」可从断点恢复' +
    '\n||details||\n' +
    'HTTP 429 {"error":{"message":"Too many requests"}}'
  );
}

function seed(): void {
  const db = getDb();
  db.prepare(
    `INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES ('ws', 'T', '/tmp', '@o')`,
  ).run();
  for (const inst of ['inst-pm', 'inst-smith']) {
    db.prepare(
      `INSERT INTO agent_definitions
         (id, name, slug, version, runtime, system_prompt, default_tools, default_mcps,
          default_skills, source, description, icon_emoji, model_provider_id, model_name, task_driven)
       VALUES (?, ?, ?, '1.0.0', 'declarative', 'p', '[]', '[]', '[]', 'custom', '', '🤖', 'prov-1', 'm', 1)`,
    ).run(inst, inst, inst);
    db.prepare(
      `INSERT INTO workspace_agent_members (instance_id, workspace_id, agent_definition_id, agent_user_id)
       VALUES (?, 'ws', ?, ?)`,
    ).run(inst, inst, `agent-${inst}`);
  }
  sessionId = insertSession({ workspaceId: 'ws', title: '协作会话', kind: 'chat' }).id;
}

/** 读 routing_json 上的连续配额续跑计数（无标记 = 0） */
function quotaCount(taskId: string): number {
  const row = getDb()
    .prepare('SELECT routing_json FROM tasks WHERE id = ?')
    .get(taskId) as { routing_json: string | null } | undefined;
  if (!row?.routing_json) return 0;
  try {
    const parsed = JSON.parse(row.routing_json) as { quotaRetryCount?: unknown };
    return typeof parsed.quotaRetryCount === 'number' ? parsed.quotaRetryCount : 0;
  } catch {
    return 0;
  }
}

/** 会话里的配额自动续跑系统通知行 */
function quotaNotices(taskId: string): Array<{ body: string }> {
  return getDb()
    .prepare(
      `SELECT body FROM messages WHERE session_id = ? AND task_id = ? AND sender = 'system' AND body LIKE '【配额受限自动续跑】%'`,
    )
    .all(sessionId, taskId) as Array<{ body: string }>;
}

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  seed();
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

describe('ledgerSettleDispatch：配额失败一律终态 failed（2026-11-30 裁定 A）', () => {
  it('配额 429（带重置时间）→ failed + 无 scheduled_at + 原因含配额信息且无「继续」指引 + 无通知 + 清计数', () => {
    ledgerInsertDispatch({ ...CHAIN, sessionId });
    const reset = new Date(Date.now() + 2 * 3600_000);
    ledgerSettleDispatch(CHAIN.taskId, 'failed', quotaErrorText(reset));

    const row = getTask(CHAIN.taskId)!;
    expect(row.status).toBe('failed');
    expect(row.scheduledAt).toBeNull();
    expect(row.errorMessage).toContain('使用上限');
    expect(row.errorMessage).toContain('已自动重试 5 次');
    expect(row.errorMessage).not.toContain('发送「继续」');
    expect(row.completedAt).not.toBeNull();
    expect(quotaCount(CHAIN.taskId)).toBe(0);
    expect(quotaNotices(CHAIN.taskId)).toHaveLength(0);
  });

  it('配额 429（无重置句/退避形态）→ 同样 failed，不排续跑', () => {
    ledgerInsertDispatch({ ...CHAIN, sessionId });
    ledgerSettleDispatch(CHAIN.taskId, 'failed', quotaErrorText(null));
    const row = getTask(CHAIN.taskId)!;
    expect(row.status).toBe('failed');
    expect(row.scheduledAt).toBeNull();
    expect(quotaCount(CHAIN.taskId)).toBe(0);
    expect(quotaNotices(CHAIN.taskId)).toHaveLength(0);
  });

  it('重复 settle（同一钩子两入口）→ 保持 failed，不重复写原因、无通知', () => {
    ledgerInsertDispatch({ ...CHAIN, sessionId });
    ledgerSettleDispatch(CHAIN.taskId, 'failed', quotaErrorText(null));
    const first = getTask(CHAIN.taskId)!.errorMessage;
    ledgerSettleDispatch(CHAIN.taskId, 'failed', quotaErrorText(null));
    const row = getTask(CHAIN.taskId)!;
    expect(row.status).toBe('failed');
    expect(row.errorMessage).toBe(first);
    expect(quotaNotices(CHAIN.taskId)).toHaveLength(0);
  });

  it('瞬时限流 429（无配额措辞）→ failed + 清计数 + 无通知', () => {
    ledgerInsertDispatch({ ...CHAIN, sessionId });
    getDb()
      .prepare(`UPDATE tasks SET routing_json = ? WHERE id = ?`)
      .run(JSON.stringify({ quotaRetryCount: 2 }), CHAIN.taskId);

    ledgerSettleDispatch(CHAIN.taskId, 'failed', transient429Text());

    const row = getTask(CHAIN.taskId)!;
    expect(row.status).toBe('failed');
    expect(row.errorMessage).toContain('服务繁忙');
    expect(row.errorMessage).not.toContain('发送「继续」');
    expect(quotaNotices(CHAIN.taskId)).toHaveLength(0);
    expect(quotaCount(CHAIN.taskId)).toBe(0);
  });

  it('非 429 失败（连接中断）→ failed + 清计数', () => {
    ledgerInsertDispatch({ ...CHAIN, sessionId });
    getDb()
      .prepare(`UPDATE tasks SET routing_json = ? WHERE id = ?`)
      .run(JSON.stringify({ quotaRetryCount: 2 }), CHAIN.taskId);

    ledgerSettleDispatch(CHAIN.taskId, 'failed', '连接中断：terminated');

    expect(getTask(CHAIN.taskId)!.status).toBe('failed');
    expect(quotaCount(CHAIN.taskId)).toBe(0);
  });

  it('成功（completed）→ 计数清零（连续性断）', () => {
    ledgerInsertDispatch({ ...CHAIN, sessionId });
    getDb()
      .prepare(`UPDATE tasks SET routing_json = ? WHERE id = ?`)
      .run(JSON.stringify({ quotaRetryCount: 1 }), CHAIN.taskId);
    ledgerSettleDispatch(CHAIN.taskId, 'completed', 'done');
    expect(quotaCount(CHAIN.taskId)).toBe(0);
  });

  it('needs_input → waiting_human + question 请求（v2 映射）+ 计数清零', () => {
    ledgerInsertDispatch({ ...CHAIN, sessionId });
    getDb()
      .prepare(`UPDATE tasks SET routing_json = ? WHERE id = ?`)
      .run(JSON.stringify({ quotaRetryCount: 1 }), CHAIN.taskId);
    ledgerSettleDispatch(CHAIN.taskId, 'needs_input', '需要人工确认');
    expect(getTask(CHAIN.taskId)!.status).toBe('waiting_human');
    expect(quotaCount(CHAIN.taskId)).toBe(0);
  });
});

describe('ledgerSettleDispatch usage 累积（配额失败也真实发生）', () => {
  it('配额失败 → 任务 failed，但 actualTokens 照常累积（本轮消耗不丢）', () => {
    ledgerInsertDispatch({ ...CHAIN, sessionId });
    ledgerSettleDispatch(CHAIN.taskId, 'failed', quotaErrorText(null), { promptTokens: 10, completionTokens: 5 });
    const row = getTask(CHAIN.taskId)!;
    expect(row.status).toBe('failed');
    expect(row.actualTokens).toBe(15);
  });

  it('失败清计数 → routing_json 不再保留 quotaRetryCount（不再有排队信封）', () => {
    ledgerInsertDispatch({ ...CHAIN, sessionId });
    getDb()
      .prepare(`UPDATE tasks SET routing_json = ? WHERE id = ?`)
      .run(JSON.stringify({ quotaRetryCount: 2 }), CHAIN.taskId);
    ledgerSettleDispatch(CHAIN.taskId, 'failed', quotaErrorText(null), { promptTokens: 5, completionTokens: 5 });
    const raw = getDb()
      .prepare('SELECT routing_json FROM tasks WHERE id = ?')
      .get(CHAIN.taskId) as { routing_json: string | null };
    const parsed = JSON.parse(raw.routing_json ?? '{}') as { quotaRetryCount?: unknown };
    expect(parsed.quotaRetryCount).toBeUndefined();
    expect(getTask(CHAIN.taskId)!.actualTokens).toBe(10);
  });
});
