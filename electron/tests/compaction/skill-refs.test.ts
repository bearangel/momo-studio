// electron/tests/compaction/skill-refs.test.ts
//
// C2 压缩后技能引用清单单测（spec 2026-12-24 §5.2，brief Task 4 Step 1）：
//   ① 无引用 → collect 返回 []，append 原样返回 summary
//   ② owner 行 context_json.skills → collect 取 { slug, name }；append 追加固定文案（逐字全文）
//   ③ steer 事件 payload.context.skills → 被收集，name !== slug 时呈现「name（slug）」
//   ④ 去重与上限：5 个 slug + limit=2 → 最近 2 条、正序返回；同 slug 两行保留最近 name
//   ⑤ 时间边界：created_at === coveredUntil 计入，更晚的不计入
//   ⑥ 畸形 context_json / 形状不符元素 → 静默跳过、绝不抛；name 缺失回落 slug
//   ⑦ 摘要上限（终审修复波）：4000 字摘要 + 引用 → 预算感知截断（截摘要尾部、清单块整块保留）；
//      真往返 upsert / get 同文；无引用 + 4000 字摘要逐字不变
//   ⑧ limit 非有限值（NaN / Infinity）→ 回落默认 12 条
//
// 夹具（momo-test-rules）：
//   - 真实 SQLite：AP_USER_DATA_DIR 临时目录 + runMigrations + closeDb（同 service.test.ts）
//   - messages 行经真实 insertMessage（支持 contextJson），created_at 由 SQL UPDATE 钉死
//   - message_events 行手插，列形状照抄 events-repo.insertEvent（id uuid / seq /
//     event_type / payload_json / created_at）
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { insertSession } from '../../src/main/storage/sessions/repo';
import { insertMessage } from '../../src/main/storage/messages/repo';
import { nextSeqForMessage } from '../../src/main/storage/messages/events-repo';
import {
  collectCompactedSkillRefs,
  appendCompactedSkillRefs,
  upsertSessionCompaction,
  getSessionCompaction,
  COMPACTION_SUMMARY_MAX_LEN,
} from '../../src/main/compaction/service';

// ─── 测试基建 ────────────────────────────────────────────────────────────────

const tmpRoot = path.join(os.tmpdir(), `ap-skill-refs-${Date.now()}-${Math.random().toString(36).slice(2)}`);

const WORKSPACE_ID = 'ws-skill-refs';
/** beforeEach 内重建（insertSession 生成随机 id，测试统一引用本变量） */
let SESSION_ID = '';

function seedWorkspace(): void {
  getDb().prepare(
    `INSERT INTO workspaces (id, name, description, directory_path, git_initialized, owner_id, icon_emoji, default_agent_instance_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
  ).run(WORKSPACE_ID, 'WS', '', '/tmp', 0, '@owner:s', '📁');
}

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  seedWorkspace();
  SESSION_ID = insertSession({ workspaceId: WORKSPACE_ID, title: 'T', titleAuto: true, kind: 'chat' }).id;
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

// ─── fixture 辅助 ────────────────────────────────────────────────────────────

/** 插入一条 owner 消息并把 created_at 钉到指定毫秒；返回消息 id */
function insertOwnerMessageAt(createdAt: number, contextJson?: string): string {
  const row = insertMessage({
    sessionId: SESSION_ID,
    sender: 'owner',
    eventType: 'm.room.message',
    body: '消息',
    ...(contextJson !== undefined ? { contextJson } : {}),
  });
  getDb().prepare('UPDATE messages SET created_at = ? WHERE id = ?').run(createdAt, row.id);
  return row.id;
}

/** 手插一条 steer 事件行（列形状照抄 events-repo.insertEvent 的 SQL） */
function insertSteerEventAt(messageId: string, createdAt: number, payloadJson: string): void {
  getDb()
    .prepare(
      `INSERT INTO message_events (id, message_id, seq, event_type, payload_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(randomUUID(), messageId, nextSeqForMessage(messageId), 'steer', payloadJson, createdAt);
}

/** 固定追加块（不含前导分隔符；与实现逐字一致） */
function expectedBlock(items: string): string {
  return `[压缩时移出上下文的技能引用] ${items}。这些技能已随被摘要的历史移出当前上下文，完整指令不在上下文中；若其中某项仍在本会话生效（如流程规范、检查清单），请再次 @ 该技能引用它，或调用 loadSkill 重新加载。`;
}

/** 固定追加文案（Interfaces 逐字全文） */
function expectedAppend(summary: string, items: string): string {
  return `${summary}\n\n${expectedBlock(items)}`;
}

// ─── ① 无引用 ────────────────────────────────────────────────────────────────

describe('无技能引用', () => {
  it('collect 返回 []，append 原样返回 summary', () => {
    const summary = '基础摘要';
    expect(collectCompactedSkillRefs(SESSION_ID, 1000)).toEqual([]);
    expect(appendCompactedSkillRefs(summary, SESSION_ID, 1000)).toBe(summary);
  });
});

// ─── ② owner 行 context_json.skills ─────────────────────────────────────────

describe('owner 行技能引用', () => {
  it('collect 返回 slug/name，append 追加固定文案逐字全文', () => {
    insertOwnerMessageAt(100, JSON.stringify({ skills: [{ slug: 'brainstorming', name: 'brainstorming' }], files: [] }));
    expect(collectCompactedSkillRefs(SESSION_ID, 1000)).toEqual([{ slug: 'brainstorming', name: 'brainstorming' }]);

    const got = appendCompactedSkillRefs('基础摘要', SESSION_ID, 1000);
    expect(got).toContain('[压缩时移出上下文的技能引用] brainstorming。');
    expect(got).toContain('loadSkill');
    expect(got).toBe(expectedAppend('基础摘要', 'brainstorming'));
  });
});

// ─── ③ steer 事件 payload.context.skills ────────────────────────────────────

describe('steer 事件技能引用', () => {
  it('payload.context.skills 被收集，items 呈现为「技能一（s1）」', () => {
    const messageId = insertOwnerMessageAt(100);
    insertSteerEventAt(
      messageId,
      200,
      JSON.stringify({
        body: '中途补充',
        context: { skills: [{ slug: 's1', name: '技能一' }], files: [], folders: [], images: [], droppedImages: [], sessions: [] },
      }),
    );

    expect(collectCompactedSkillRefs(SESSION_ID, 1000)).toEqual([{ slug: 's1', name: '技能一' }]);
    expect(appendCompactedSkillRefs('基础摘要', SESSION_ID, 1000)).toBe(expectedAppend('基础摘要', '技能一（s1）'));
  });
});

// ─── ④ 去重与上限 ────────────────────────────────────────────────────────────

describe('去重与上限', () => {
  it('5 个不同 slug + limit=2 → 最近 2 条、正序（早的在前）', () => {
    for (let i = 1; i <= 5; i++) {
      insertOwnerMessageAt(i * 100, JSON.stringify({ skills: [{ slug: `s${i}`, name: `技能${i}` }], files: [] }));
    }
    expect(collectCompactedSkillRefs(SESSION_ID, 1000, 2)).toEqual([
      { slug: 's4', name: '技能4' },
      { slug: 's5', name: '技能5' },
    ]);
    // 缺省 limit = 12：5 条全收，按时间正序
    expect(collectCompactedSkillRefs(SESSION_ID, 1000)).toEqual([
      { slug: 's1', name: '技能1' },
      { slug: 's2', name: '技能2' },
      { slug: 's3', name: '技能3' },
      { slug: 's4', name: '技能4' },
      { slug: 's5', name: '技能5' },
    ]);
  });

  it('同 slug 两行（旧 name 旧、新 name 新）→ 一条、name 取最近的新', () => {
    insertOwnerMessageAt(100, JSON.stringify({ skills: [{ slug: 'same', name: '旧' }], files: [] }));
    insertOwnerMessageAt(200, JSON.stringify({ skills: [{ slug: 'same', name: '新' }], files: [] }));
    expect(collectCompactedSkillRefs(SESSION_ID, 1000)).toEqual([{ slug: 'same', name: '新' }]);
  });

  it('limit 非有限值（NaN / Infinity）→ 回落默认 12 条', () => {
    for (let i = 1; i <= 13; i++) {
      insertOwnerMessageAt(i * 100, JSON.stringify({ skills: [{ slug: `s${i}`, name: `技能${i}` }], files: [] }));
    }
    const byNaN = collectCompactedSkillRefs(SESSION_ID, 2000, Number.NaN);
    const byInfinity = collectCompactedSkillRefs(SESSION_ID, 2000, Number.POSITIVE_INFINITY);
    expect(byNaN).toHaveLength(12);
    expect(byNaN.map((r) => r.slug)).toEqual(Array.from({ length: 12 }, (_, i) => `s${i + 2}`));
    expect(byInfinity).toEqual(byNaN);
  });
});

// ─── ⑤ 时间边界 ──────────────────────────────────────────────────────────────

describe('时间边界（coveredUntil）', () => {
  it('created_at === coveredUntil 计入；更晚的不计入', () => {
    insertOwnerMessageAt(500, JSON.stringify({ skills: [{ slug: 'at-bound', name: 'at-bound' }], files: [] }));
    insertOwnerMessageAt(501, JSON.stringify({ skills: [{ slug: 'after-bound', name: 'after-bound' }], files: [] }));
    // steer 事件同样按事件 created_at 判断：边界计入、更晚不计入
    const messageId = insertOwnerMessageAt(500);
    insertSteerEventAt(
      messageId,
      500,
      JSON.stringify({ body: '边界补充', context: { skills: [{ slug: 'ev-bound', name: 'ev-bound' }] } }),
    );
    insertSteerEventAt(
      messageId,
      501,
      JSON.stringify({ body: '更晚补充', context: { skills: [{ slug: 'ev-after', name: 'ev-after' }] } }),
    );

    const refs = collectCompactedSkillRefs(SESSION_ID, 500);
    // 同毫秒跨来源（消息行 / 事件）不约定先后，这里只断言集合与条数
    expect(refs).toHaveLength(2);
    expect(refs.map((r) => r.slug)).toEqual(expect.arrayContaining(['at-bound', 'ev-bound']));
  });
});

// ─── ⑥ 畸形输入静默跳过 ──────────────────────────────────────────────────────

describe('畸形 context_json / 元素形状防御', () => {
  it('非 JSON、skills 非数组、slug 非字符串 → 不抛、被跳过', () => {
    insertOwnerMessageAt(100, 'not json');
    insertOwnerMessageAt(200, '{"skills":"x"}');
    insertOwnerMessageAt(300, '{"skills":[{"slug":1}]}');

    expect(() => collectCompactedSkillRefs(SESSION_ID, 1000)).not.toThrow();
    expect(collectCompactedSkillRefs(SESSION_ID, 1000)).toEqual([]);
    expect(appendCompactedSkillRefs('基础摘要', SESSION_ID, 1000)).toBe('基础摘要');
  });

  it('name 缺失 / 非字符串 / 空串 → 回落 slug', () => {
    insertOwnerMessageAt(100, JSON.stringify({ skills: [{ slug: 'no-name' }] }));
    insertOwnerMessageAt(200, JSON.stringify({ skills: [{ slug: 'num-name', name: 42 }] }));
    insertOwnerMessageAt(300, JSON.stringify({ skills: [{ slug: 'empty-name', name: '' }] }));

    expect(collectCompactedSkillRefs(SESSION_ID, 1000)).toEqual([
      { slug: 'no-name', name: 'no-name' },
      { slug: 'num-name', name: 'num-name' },
      { slug: 'empty-name', name: 'empty-name' },
    ]);
    expect(appendCompactedSkillRefs('基础摘要', SESSION_ID, 1000)).toBe(
      expectedAppend('基础摘要', 'no-name、num-name、empty-name'),
    );
  });
});

// ─── ⑦ 摘要 4000 字上限：预算感知截断（终审修复波） ──────────────────────────

describe('压缩摘要上限与预算感知截断', () => {
  it('4000 字摘要 + 技能引用 → 结果 ≤ 4000、截摘要正文尾部、清单块整块保留', () => {
    insertOwnerMessageAt(100, JSON.stringify({ skills: [{ slug: 'brainstorming', name: 'brainstorming' }], files: [] }));
    const base = '摘'.repeat(COMPACTION_SUMMARY_MAX_LEN);
    const block = expectedBlock('brainstorming');
    const got = appendCompactedSkillRefs(base, SESSION_ID, 1000);

    expect(got.length).toBeLessThanOrEqual(COMPACTION_SUMMARY_MAX_LEN);
    expect(got.endsWith(block)).toBe(true);
    expect(got).toContain('loadSkill');
    const baseBudget = COMPACTION_SUMMARY_MAX_LEN - 2 - block.length;
    expect(got).toBe(`${base.slice(0, baseBudget)}\n\n${block}`);
  });

  it('真往返：追加后的 finalSummary 落库后与 getSessionCompaction 逐字相等（含完整块）', () => {
    insertOwnerMessageAt(100, JSON.stringify({ skills: [{ slug: 'brainstorming', name: 'brainstorming' }], files: [] }));
    const base = '摘'.repeat(COMPACTION_SUMMARY_MAX_LEN);
    const finalSummary = appendCompactedSkillRefs(base, SESSION_ID, 1000);
    upsertSessionCompaction(SESSION_ID, finalSummary, 1000);
    const stored = getSessionCompaction(SESSION_ID);
    expect(stored?.summary).toBe(finalSummary);
    expect(stored!.summary).toContain('[压缩时移出上下文的技能引用]');
    expect(stored!.summary.endsWith(expectedBlock('brainstorming'))).toBe(true);
  });

  it('无引用 + 4000 字摘要 → 逐字返回原摘要（不截断）', () => {
    const base = '摘'.repeat(COMPACTION_SUMMARY_MAX_LEN);
    expect(appendCompactedSkillRefs(base, SESSION_ID, 1000)).toBe(base);
  });
});
