// electron/tests/storage/skill-categories-repo.test.ts
//
// 技能分类表 repo（技能库界面优化设计 2026-12-04 §6.1，迁移 095）。锁什么：
//   - 迁移 095 已注册进迁移链（末位哨兵随迁移 096 model_providers.stream_idle_timeout_sec 落地移交）；建出 skill_categories：四列、联合主键
//   - 迁移 SQL 重复执行不炸（CREATE TABLE IF NOT EXISTS）
//   - 同来源同 slug 重复设置是覆盖，不是两行；覆盖是原地 UPDATE，不是删行重插
//   - 同 slug 不同来源各占一行（系统预置与自定义同 slug 并存的 fork 语义）；删行幂等
//   - updated_at 由 SQL datetime('now') 产出，覆盖时随本次写入刷新
//   - 边界：空表返回空 Map；表不存在（没跑迁移的库）时直接抛错，由调用方兜底
//
// 夹具：真实迁移链（runMigrations / closeDb，仿 tests/agent/team-capabilities.test.ts）。
// 每条用例一个全新的用户数据目录——同一 worker 内库文件跨用例留存，不换目录的话
// 「空表」类断言会被前序用例写的行污染。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 只静音日志（进程边界：控制台 / 日志文件）——迁移链、库、被测 repo 全部真实。
// 不静音的话每条用例打印近百行「Applying migration」，淹没真正的失败信息。
vi.mock('../../src/main/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { loadMigrations } from '../../src/main/storage/migrations';
import { migration095 } from '../../src/main/storage/migrations/095_skill_categories';
import {
  getSkillCategoryMap,
  upsertSkillCategory,
  deleteSkillCategoryRow,
} from '../../src/main/storage/skill-categories/repo';

const tmpRoot = path.join(os.tmpdir(), `ap-skill-categories-${Date.now()}`);

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

describe('skill_categories repo', () => {
  it('迁移 095 建表：四列、联合主键', () => {
    runMigrations();
    const cols = getDb().prepare('PRAGMA table_info(skill_categories)').all() as Array<{ name: string; pk: number }>;
    expect(cols.map((c) => c.name)).toEqual(['source', 'slug', 'category', 'updated_at']);
    expect(cols.filter((c) => c.pk > 0).length).toBe(2);
  });
  it('同来源同 slug 重复设置是覆盖，不是两行', () => {
    runMigrations();
    upsertSkillCategory('custom', 'a', '一');
    upsertSkillCategory('custom', 'a', '二');
    expect(getSkillCategoryMap()).toEqual(new Map([['custom:a', '二']]));
  });
  it('同 slug 不同来源各占一行；删行幂等', () => {
    upsertSkillCategory('custom', 'a', '一');
    upsertSkillCategory('builtin', 'a', '二');
    expect(getSkillCategoryMap().size).toBe(2);
    deleteSkillCategoryRow('custom', 'a');
    deleteSkillCategoryRow('custom', 'a');
    expect(getSkillCategoryMap()).toEqual(new Map([['builtin:a', '二']]));
  });
  it('迁移 SQL 重复执行不炸', () => {
    expect(() => getDb().exec(migration095.sql)).not.toThrow();
  });

  it('迁移 095 已注册进迁移链（末位哨兵随迁移 096 移交）', () => {
    const versions = loadMigrations().map((m) => m.version);
    expect(versions.at(-1)).toBe(96); // 末位哨兵随迁移 096（model_providers.stream_idle_timeout_sec）落地移交
    expect(versions.filter((v) => v === 95)).toHaveLength(1);
    // 链升序（与兄弟哨兵用例同款断言——runner 依赖升序执行）
    expect(versions).toEqual([...versions].sort((a, b) => a - b));
  });

  it('联合主键就是 (source, slug)，按这两个字段命中', () => {
    const pkCols = (
      getDb().prepare('PRAGMA table_info(skill_categories)').all() as Array<{ name: string; pk: number }>
    )
      .filter((c) => c.pk > 0)
      .sort((a, b) => a.pk - b.pk)
      .map((c) => c.name);
    expect(pkCols).toEqual(['source', 'slug']);
  });

  it('空表返回空 Map（不是 null、不抛）', () => {
    const map = getSkillCategoryMap();
    expect(map).toBeInstanceOf(Map);
    expect(map.size).toBe(0);
  });

  it("updated_at 由 SQL datetime('now') 产出；覆盖时随本次写入刷新", () => {
    const db = getDb();
    const readUpdatedAt = () =>
      (
        db
          .prepare("SELECT updated_at FROM skill_categories WHERE source = 'custom' AND slug = 'a'")
          .get() as { updated_at: string }
      ).updated_at;
    // SQLite datetime('now') 的形态：'YYYY-MM-DD HH:MM:SS'（区别于 JS 侧绑定的 ISO 串）
    const sqlDateTime = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;

    upsertSkillCategory('custom', 'a', '一');
    expect(readUpdatedAt()).toMatch(sqlDateTime);

    // 把时间拨回过去再覆盖一次：updated_at 必须跟着本次写入走（excluded.updated_at）
    db.prepare("UPDATE skill_categories SET updated_at = '2000-01-01 00:00:00'").run();
    upsertSkillCategory('custom', 'a', '二');
    expect(readUpdatedAt()).not.toBe('2000-01-01 00:00:00');
    expect(readUpdatedAt()).toMatch(sqlDateTime);
  });

  it('覆盖是原地 UPDATE，不是删行重插（禁 INSERT OR REPLACE）', () => {
    const db = getDb();
    // SQLite 里 INSERT OR REPLACE 是「先删旧行、再插新行」；删行会触发 DELETE 触发器——
    // 前提是 recursive_triggers 打开（默认关）。用一张旁表记下删行事件。
    db.pragma('recursive_triggers = ON');
    db.exec(`
      CREATE TABLE skill_categories_deleted (source TEXT NOT NULL, slug TEXT NOT NULL);
      CREATE TRIGGER trg_skill_categories_audit_delete
        AFTER DELETE ON skill_categories
        BEGIN
          INSERT INTO skill_categories_deleted (source, slug) VALUES (OLD.source, OLD.slug);
        END;
    `);
    const deletedRows = () =>
      db.prepare('SELECT source, slug FROM skill_categories_deleted ORDER BY rowid').all() as Array<{
        source: string;
        slug: string;
      }>;

    upsertSkillCategory('custom', 'a', '一');
    upsertSkillCategory('custom', 'a', '二');
    expect(getSkillCategoryMap()).toEqual(new Map([['custom:a', '二']]));
    expect(deletedRows()).toEqual([]);

    // 触发器确实在工作：真删行会被记下
    deleteSkillCategoryRow('custom', 'a');
    expect(deletedRows()).toEqual([{ source: 'custom', slug: 'a' }]);
  });

  it('表不存在（没跑迁移的库）：三个函数都直接抛错，不吞——由调用方兜底', () => {
    // 迁移链已跑到最新，这里把表删掉，复刻「库已打开、迁移 095 未执行」的状态
    getDb().exec('DROP TABLE skill_categories');
    expect(() => getSkillCategoryMap()).toThrow(/no such table: skill_categories/);
    expect(() => upsertSkillCategory('custom', 'a', '一')).toThrow(/no such table: skill_categories/);
    expect(() => deleteSkillCategoryRow('custom', 'a')).toThrow(/no such table: skill_categories/);
  });
});
