// electron/src/main/storage/migrations/091_mcp_oauth_client_config.ts
//
// v91：MCP OAuth 预注册客户端（spec 2026-11-30）——两表各加一列：
// 1. mcp_definitions.oauth_client_json：每个 MCP 的 OAuth 设置块 JSON
//    （clientId / scope / 回调地址覆盖 / 授权服务器元数据地址；NULL = 未设置）。
// 2. oauth_connections.registered_redirect_uri：连接行上服务端登记的回调地址
//    （预注册/复用客户端时实际用过的 redirect_uri；NULL = 未登记）。
//
// forward-only：只加 nullable 列，存量行 NULL、零行为变化，无数据迁移；
// ALTER 由 schema_migrations 版本记账保证每个库只跑一次（SQLite ADD COLUMN
// 无 IF NOT EXISTS）。
import type { Migration } from './index';

export const migration091: Migration = {
  version: 91,
  sql: `
-- MCP 的 OAuth 设置块（JSON；NULL = 未设置，走发现/动态注册）
ALTER TABLE mcp_definitions ADD COLUMN oauth_client_json TEXT;

-- 连接行上服务端登记的回调地址（NULL = 未登记）
ALTER TABLE oauth_connections ADD COLUMN registered_redirect_uri TEXT;
`,
};
