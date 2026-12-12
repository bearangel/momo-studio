// electron/src/main/sandbox/proc-ledger.ts
//
// Windows 进程归属台账持久化（设计 docs/specs/2026-12-11-windows-process-ownership-design.md §5.3 / D8）。
//
// 落点：kv_store 表的 proc_ledger 键（JSON，零迁移）；内容仅含根登记项与观测项，不存进程命令行（D15）。
// 容错红线：读写任何异常（库未初始化缺 kv_store 表、坏 JSON、顶层结构不对、版本号不是 1）一律只记
// logger.warn、绝不向外抛错；读失败返回空台账，保证应用启动与回合运行不被台账故障卡死。
// 向前兼容：旧格式 RootRecord 缺 spawnCalledAt（字段为 undefined）归一为 null；其余字段缺失或类型不对
// 视为非法条目跳过（不把脏值静默降级为 null/false，避免放宽归属时间边界或丢失保留态）。
//
// 模块边界：主进程专属：零 electron 依赖、零顶层副作用，不被 agent/tools/ 子进程工具模块直接导入；
// 对 win-process-ownership 仅做类型导入。

import { getDb } from '../storage/db';
import { logger } from '../logger';
import type { ObservedRecord, RootRecord } from './win-process-ownership';

export interface ProcLedger {
  version: 1;
  roots: RootRecord[];
  observed: ObservedRecord[];
}

export const PROC_LEDGER_KEY = 'proc_ledger';

function emptyLedger(): ProcLedger {
  return { version: 1, roots: [], observed: [] };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonNegSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isFiniteNum(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isNullableFiniteNum(value: unknown): value is number | null {
  return value === null || isFiniteNum(value);
}

/** 校验并提取单条根登记项；旧格式缺 spawnCalledAt 归一为 null，其余字段非法返回 null（整条跳过） */
function parseRootRecord(item: unknown): RootRecord | null {
  if (!isRecord(item)) return null;
  if (!isNonNegSafeInt(item.pid)) return null;
  if (!isFiniteNum(item.spawnedAt)) return null;
  const rawSpawnCalledAt = item.spawnCalledAt;
  if (rawSpawnCalledAt !== undefined && !isNullableFiniteNum(rawSpawnCalledAt)) return null;
  if (!isNullableFiniteNum(item.exitedAt)) return null;
  if (!isNullableFiniteNum(item.lastSeenAt)) return null;
  if (typeof item.streamSessionId !== 'string') return null;
  if (typeof item.kept !== 'boolean') return null;
  return {
    pid: item.pid,
    spawnCalledAt: rawSpawnCalledAt === undefined ? null : rawSpawnCalledAt,
    spawnedAt: item.spawnedAt,
    exitedAt: item.exitedAt,
    lastSeenAt: item.lastSeenAt,
    streamSessionId: item.streamSessionId,
    kept: item.kept,
  };
}

/** 校验并提取单条观测项；任一必填字段类型不对返回 null（整条跳过） */
function parseObservedRecord(item: unknown): ObservedRecord | null {
  if (!isRecord(item)) return null;
  if (!isNonNegSafeInt(item.pid)) return null;
  if (!isNonNegSafeInt(item.ppid)) return null;
  if (!isFiniteNum(item.startMs)) return null;
  if (typeof item.name !== 'string') return null;
  if (!isNonNegSafeInt(item.rootPid)) return null;
  if (!isFiniteNum(item.rootSpawnedAt)) return null;
  if (!isFiniteNum(item.lastSeenAt)) return null;
  return {
    pid: item.pid,
    ppid: item.ppid,
    startMs: item.startMs,
    name: item.name,
    rootPid: item.rootPid,
    rootSpawnedAt: item.rootSpawnedAt,
    lastSeenAt: item.lastSeenAt,
  };
}

/** 从 kv_store 读取进程台账；损坏 / 缺表 / 版本不匹配 / 任何异常均 warn 并返回空台账，不抛 */
export function loadProcLedger(): ProcLedger {
  let raw: string;
  try {
    const row = getDb()
      .prepare('SELECT value FROM kv_store WHERE key = ?')
      .get(PROC_LEDGER_KEY) as { value: string } | undefined;
    if (row === undefined) return emptyLedger();
    raw = row.value;
  } catch (err) {
    logger.warn('读取 Windows 进程台账失败，按空台账处理', {
      error: err instanceof Error ? err.message : String(err),
    });
    return emptyLedger();
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // 不回显原文或 JSON.parse 报错细节，防止无关内容进日志
    logger.warn('Windows 进程台账 JSON 损坏，按空台账处理', { reason: 'invalid_json' });
    return emptyLedger();
  }

  if (!isRecord(parsed)) {
    logger.warn('Windows 进程台账顶层不是对象，按空台账处理', { reason: 'not_object' });
    return emptyLedger();
  }
  if (parsed.version !== 1) {
    logger.warn('Windows 进程台账版本号不受支持，按空台账处理', { version: parsed.version });
    return emptyLedger();
  }
  if (!Array.isArray(parsed.roots) || !Array.isArray(parsed.observed)) {
    logger.warn('Windows 进程台账缺少 roots 或 observed 数组，按空台账处理', { reason: 'invalid_shape' });
    return emptyLedger();
  }

  const roots: RootRecord[] = [];
  let skippedRoots = 0;
  for (const item of parsed.roots) {
    const rec = parseRootRecord(item);
    if (rec === null) skippedRoots += 1;
    else roots.push(rec);
  }

  const observed: ObservedRecord[] = [];
  let skippedObserved = 0;
  for (const item of parsed.observed) {
    const rec = parseObservedRecord(item);
    if (rec === null) skippedObserved += 1;
    else observed.push(rec);
  }

  if (skippedRoots > 0 || skippedObserved > 0) {
    logger.warn('Windows 进程台账存在非法条目，已跳过', { skippedRoots, skippedObserved });
  }

  return { version: 1, roots, observed };
}

/** 把进程台账覆盖写入 kv_store；任何异常只 warn，不抛 */
export function saveProcLedger(l: ProcLedger): void {
  try {
    getDb()
      .prepare(
        `INSERT INTO kv_store (key, value, updated_at) VALUES (?, ?, datetime('now'))
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(PROC_LEDGER_KEY, JSON.stringify(l));
  } catch (err) {
    logger.warn('写入 Windows 进程台账失败', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
