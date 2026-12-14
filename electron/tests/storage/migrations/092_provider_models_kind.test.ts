// electron/tests/storage/migrations/092_provider_models_kind.test.ts
//
// 迁移 092 回归锁：provider_models.kind 三态列（NULL=未决定，走 resolve 链；
// 值域 chat/embedding/rerank）。CHECK 值域由触发器模拟（SQLite ALTER 不能带
// CHECK，先例 v29 trg_tasks_target_exclusive_*），覆盖三面：
//   ① up 后列存在（TEXT）且旧行全 NULL（down→种旧行→up 重放模拟 092 之前的库）
//   ② 值域闸门拒坏值（INSERT / UPDATE 双路，合法三值与 NULL 放行）
//   ③ down 重放可逆（列与两个校验触发器都删净，删后表写路径不受残留污染）
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runMigrations, closeDb, getDb } from '../../../src/main/storage/db';
import { loadMigrations } from '../../../src/main/storage/migrations';
import { migration092 } from '../../../src/main/storage/migrations/092_provider_models_kind';

const tmpRoot = path.join(
  os.tmpdir(),
  `ap-mig092-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);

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

function seedProvider(id: string): void {
  getDb()
    .prepare(
      `INSERT INTO model_providers
         (id, name, base_url, api_key_ref, default_model, is_default, platform, preset_key)
       VALUES (?, ?, 'https://api.test.com', 'ref', NULL, 0, 'openai', NULL)`,
    )
    .run(id, id);
}

function seedModelRow(providerId: string, modelId: string): void {
  getDb()
    .prepare(`INSERT INTO provider_models (provider_id, model_id, enabled, added_at) VALUES (?, ?, 1, 1)`)
    .run(providerId, modelId);
}

function kindColumn(): { name: string; type: string } | undefined {
  return (
    getDb().prepare('PRAGMA table_info(provider_models)').all() as { name: string; type: string }[]
  ).find((c) => c.name === 'kind');
}

function kindTriggers(): string[] {
  return (
    getDb()
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'trg_provider_models_kind%'",
      )
      .all() as { name: string }[]
  ).map((r) => r.name);
}

describe('migration092 provider_models.kind 三态列', () => {
  it('up 后 kind 列存在（TEXT），旧行全 NULL', () => {
    // runMigrations 已跑完 092：列存在、类型 TEXT（nullable 无默认）
    const col = kindColumn();
    expect(col).toBeDefined();
    expect(col?.type).toBe('TEXT');
    // 092 之前的旧库模拟：down 删列 → 种旧行 → up 重放，旧行 kind 必须全 NULL
    seedProvider('p-old');
    const db = getDb();
    db.exec(migration092.down);
    seedModelRow('p-old', 'legacy-model-a');
    seedModelRow('p-old', 'legacy-model-b');
    db.exec(migration092.up);
    const kinds = db
      .prepare('SELECT model_id, kind FROM provider_models WHERE provider_id = ?')
      .all('p-old') as { model_id: string; kind: string | null }[];
    expect(kinds).toHaveLength(2);
    for (const row of kinds) expect(row.kind).toBeNull();
  });

  it('值域闸门：坏值 INSERT / UPDATE 双路抛错，合法三值与 NULL 放行', () => {
    seedProvider('p-gate');
    const db = getDb();
    const insertWithKind = (modelId: string, kind: string | null): void => {
      db.prepare(
        'INSERT INTO provider_models (provider_id, model_id, enabled, added_at, kind) VALUES (?, ?, 1, 1, ?)',
      ).run('p-gate', modelId, kind);
    };
    // 坏值：INSERT 与 UPDATE 两路都须被触发器 ABORT（零副作用）
    expect(() => insertWithKind('m-bad', 'audio')).toThrow(/provider_models\.kind/);
    insertWithKind('m-ok', 'chat');
    expect(() =>
      db.prepare('UPDATE provider_models SET kind = ? WHERE model_id = ?').run('audio', 'm-ok'),
    ).toThrow(/provider_models\.kind/);
    // 合法值：三种类别各占一行，NULL（未决定）同样放行
    insertWithKind('m-embedding', 'embedding');
    insertWithKind('m-rerank', 'rerank');
    insertWithKind('m-null', null);
    const kinds = db
      .prepare('SELECT model_id, kind FROM provider_models WHERE provider_id = ? ORDER BY model_id')
      .all('p-gate') as { model_id: string; kind: string | null }[];
    expect(kinds).toEqual([
      // ABORT 的 INSERT 零副作用：坏值行 m-bad 根本未落库（上仅 4 行）
      { model_id: 'm-embedding', kind: 'embedding' },
      { model_id: 'm-null', kind: null },
      { model_id: 'm-ok', kind: 'chat' }, // ABORT 的 UPDATE 零副作用：仍为原值
      { model_id: 'm-rerank', kind: 'rerank' },
    ]);
    expect(
      db.prepare('SELECT model_id FROM provider_models WHERE model_id = ?').get('m-bad'),
    ).toBeUndefined();
  });

  it('down 重放可逆：列与校验触发器删净，up 后恢复可写', () => {
    seedProvider('p-re');
    seedModelRow('p-re', 'm-re');
    const db = getDb();
    db.exec(migration092.down);
    // 列消失、两个校验触发器删净（触发器残留会让该表一切 UPDATE 因 NEW.kind 失效而炸）
    expect(kindColumn()).toBeUndefined();
    expect(kindTriggers()).toEqual([]);
    // 残留污染探针：down 后表写路径必须完全正常
    db.prepare('UPDATE provider_models SET enabled = 0 WHERE model_id = ?').run('m-re');
    // up 恢复：列回来、触发器回来、kind 可写
    db.exec(migration092.up);
    expect(kindColumn()?.type).toBe('TEXT');
    expect(kindTriggers()).toHaveLength(2);
    db.prepare('UPDATE provider_models SET kind = ? WHERE model_id = ?').run('embedding', 'm-re');
    const row = db
      .prepare('SELECT kind FROM provider_models WHERE model_id = ?')
      .get('m-re') as { kind: string };
    expect(row.kind).toBe('embedding');
  });

  it('092 注册为顺延迁移，链升序且无重复（末位哨兵随 096 落地移交）', () => {
    const versions = loadMigrations().map((m) => m.version);
    expect(versions.at(-1)).toBe(96); // 末位哨兵随迁移 096（model_providers.stream_idle_timeout_sec）落地移交
    expect(versions).toContain(91);
    // 版本唯一性（重复注册会让 runner 静默跳过第二条，属契约破坏）
    expect(new Set(versions).size).toBe(versions.length);
    // 链升序（runner 依赖升序判定断点）
    expect(versions).toEqual([...versions].sort((a, b) => a - b));
  });
});
