// electron/src/main/storage/migrations/092_provider_models_kind.ts
//
// Migration 092：provider_models 加 kind 列（2026-12-01 模型用途类别 kind
// 能力位）。语义：kind 是 (provider, model) 级用途类别，取值 'chat' /
// 'embedding' / 'rerank'（与 llm/provider-presets.ts 的 ModelKind 词汇一致）；
// NULL = 未决定，走 resolve 链（后续任务消费，本迁移只落列与值域闸门）。
//
// CHECK 值域用触发器模拟：SQLite 的 ALTER TABLE ADD COLUMN 无法携带 CHECK
// 约束，触发器是增量加值域的唯一途径（先例：v29 任务委派目标三列互斥
// trg_tasks_target_exclusive_*，同样 SELECT RAISE(ABORT)）。BEFORE INSERT 与
// BEFORE UPDATE 各一，违规即中止写入、零副作用。
//
// down 为真回滚（模块内供测试直调，迁移数组只接 .up，约定同 045）；须先删
// 两个触发器再删列——SQLite DROP COLUMN 遇触发器引用会失败，且触发器残留
// 会让该表一切 UPDATE 因 NEW.kind 失效而炸。
export interface Migration092 {
  version: number;
  up: string;
  down: string;
}

export const migration092: Migration092 = {
  version: 92,
  up: `
    -- 模型用途类别（NULL=未决定走 resolve 链；'chat' / 'embedding' / 'rerank'）
    ALTER TABLE provider_models ADD COLUMN kind TEXT;

    -- 值域闸门：SQLite ALTER 不能带 CHECK，触发器模拟（先例 v29 三列互斥）
    CREATE TRIGGER trg_provider_models_kind_insert
    BEFORE INSERT ON provider_models
    BEGIN
      SELECT CASE WHEN
        NEW.kind IS NOT NULL AND NEW.kind NOT IN ('chat', 'embedding', 'rerank')
      THEN RAISE(ABORT, 'provider_models.kind 只接受 chat/embedding/rerank 或 NULL') END;
    END;

    CREATE TRIGGER trg_provider_models_kind_update
    BEFORE UPDATE ON provider_models
    BEGIN
      SELECT CASE WHEN
        NEW.kind IS NOT NULL AND NEW.kind NOT IN ('chat', 'embedding', 'rerank')
      THEN RAISE(ABORT, 'provider_models.kind 只接受 chat/embedding/rerank 或 NULL') END;
    END;
  `.trim(),
  down: `
    -- 先删触发器再删列：DROP COLUMN 遇触发器引用会失败，触发器残留则
    -- 该表一切 UPDATE 因 NEW.kind 失效而炸
    DROP TRIGGER IF EXISTS trg_provider_models_kind_insert;
    DROP TRIGGER IF EXISTS trg_provider_models_kind_update;
    ALTER TABLE provider_models DROP COLUMN kind;
  `.trim(),
};
