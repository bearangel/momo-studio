// electron/src/main/storage/migrations/096_model_providers_stream_idle_timeout.ts
//
// v96：模型供应商流空闲超时可配置——model_providers 新增 stream_idle_timeout_sec 列（nullable INTEGER）。
// 用户按供应商设置该供应商 LLM 流空闲及等待响应头的超时秒数
//（spec docs/specs/2026-12-14-provider-stream-idle-timeout-design.md）。
//
// 语义：NULL = 未设置（按默认 600 秒生效）；0 = 不限制（仅对可中断对话/任务回合生效，
// 无取消入口的主进程调用回退 600 秒兜底）；30–3600 = 自定义秒数上限。
//
// nullable：存量行无需回填即可自动归 NULL（升级后默认从 120 秒抬升至 600 秒），无数据迁移。
import type { Migration } from '.';

export const migration096: Migration = {
  version: 96,
  sql: `ALTER TABLE model_providers ADD COLUMN stream_idle_timeout_sec INTEGER NULL;`,
};
