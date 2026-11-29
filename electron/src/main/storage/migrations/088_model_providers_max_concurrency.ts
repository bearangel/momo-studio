// electron/src/main/storage/migrations/088_model_providers_max_concurrency.ts
//
// v88：供应商派发并发上限——model_providers 新增 max_concurrency 列（nullable INTEGER）。
// 用户按供应商设置该供应商同时派发的子任务数上限，派发并发闸门按行读取
//（spec docs/specs/2026-11-28-dispatch-provider-concurrency-design.md）。
//
// 语义：NULL = 未设置（闸门按默认 3）；0 = 不限制；1–64 = 上限。
//
// nullable：存量行无需回填即可保持旧行为（NULL 走默认值），无数据迁移。
import type { Migration } from '.';

export const migration088: Migration = {
  version: 88,
  sql: `ALTER TABLE model_providers ADD COLUMN max_concurrency INTEGER NULL;`,
};
