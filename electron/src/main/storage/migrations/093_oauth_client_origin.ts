// electron/src/main/storage/migrations/093_oauth_client_origin.ts
//
// v93：oauth_connections 加 client_origin 列（清空 Client ID 后不再复用预注册客户端，
// OAuth 后续小修复批次 Task 5）。语义：连接行的客户端是怎么来的——
// 'preregistered' = 预注册（用户在「高级：OAuth 设置」填写的 Client ID）；
// 'dynamic' = 自动获得（RFC 7591 动态注册，或复用自动获得的客户端）；
// NULL = 非 mcp 来源的连接（manual / preset），或升级前的存量行——存量连接都来自
// 动态注册，NULL 视为自动获得，迁移不回填。
//
// 复用级（store.findRegisteredClient）排除 'preregistered'：「清空 Client ID」=
// 用户想回到自动注册，预注册客户端不再被复用级捞回来。
//
// forward-only：只加 nullable 列，存量行 NULL、零行为变化，无数据迁移；
// ALTER 由 schema_migrations 版本记账保证每个库只跑一次（SQLite ADD COLUMN
// 无 IF NOT EXISTS）。
// 值域由 `OAuthClientOrigin` + 单一写入点约束，不设 DB 闸门；写入面扩大
// （加入 PATCHABLE 或新增写入者）时照 092 触发器模式补。
import type { Migration } from './index';

export const migration093: Migration = {
  version: 93,
  sql: `
-- 连接行的客户端来源（'preregistered' = 预注册；'dynamic' = 自动获得；
-- NULL = 非 mcp 来源或升级前存量行，均视为自动获得）
ALTER TABLE oauth_connections ADD COLUMN client_origin TEXT;
`,
};
