// electron/src/main/settings/crud.ts
//
// 全局/会话级配置的 CRUD + 优先级解析。
// 全局配置存 kv_store（key='global_settings'，value=JSON）；
// 会话级配置存 sessions.settings_json（v23 起取代 v1 的房间级设置表，读写经 sessions repo 转调）。

import { getDb } from '../storage/db';
import { getSessionSettings } from '../storage/sessions/repo';
import type { FileIoMode } from '../files/file-io/types';
import type { SandboxOpenExternalPolicy } from '../sandbox/types';

/** 默认模型引用：指向某供应商模型列表中的一个模型 */
export interface DefaultModelRef {
  providerId: string;
  modelId: string;
}

/**
 * 主窗口关闭行为（spec 2026-12-29 系统托盘 §5.6）：ask=点关闭弹询问（缺省）/
 * tray=缩回托盘 / quit=直接退出。缺省与非法值的收敛在关闭协调器的
 * resolveCloseBehavior——本层读侧透传、不写默认值。
 */
export type CloseBehavior = 'ask' | 'tray' | 'quit';

/** 全局会话配置 */
export interface GlobalSettings {
  /** 工具调用上限默认值。-1=无限, 0=禁用, N=上限 */
  maxToolCalls: number;
  /** 审计日志全局容量上限（MB）；workspace 级可覆盖。默认 100。 */
  auditQuotaMb: number;
  /** 四类默认模型（P2 只存不消费；向量/重排暂无功能消费（知识库未立项），配置先行；会话 fallback P3 接线） */
  defaultChatModel?: DefaultModelRef;
  defaultMultimodalModel?: DefaultModelRef;
  defaultEmbeddingModel?: DefaultModelRef;
  defaultRerankModel?: DefaultModelRef;
  /** 全局并发任务上限（global_settings 表 v21 单行配置，默认 3）。 */
  maxConcurrentTasks?: number;
  /** v2.2：记忆系统总开关（false=停止注入与提取；DB 保留） */
  memoryEnabled?: boolean;
  /** v2.2 P2：自动提取子开关（false=跳过提取管线，注入不受影响）；默认 true */
  memoryExtractionEnabled?: boolean;
  /** v2.4：OS 沙箱模式（strict=不可用则 bash 拒绝执行；permissive=降级运行+标记）；默认 strict */
  sandboxMode?: 'strict' | 'permissive';
  /**
   * v2.4：沙箱内网络出站布尔开关（已被 sandboxNetworkPolicy 三态取代）。旧键留存
   * 不删——回滚到旧版本时仍可读到原值；本字段不再被生产消费（读侧经 sandbox/settings.ts 迁移）。
   */
  sandboxNetwork?: boolean;
  /**
   * v2.4.x：沙箱网络出站三态策略（spec 2026-09-13 §4：deny 全断 / ask 失败后阻塞
   * 询问（默认）/ allow 全放行）。注意：读侧只在「kv 有行」时透传本字段（缺省
   * undefined），由 sandbox/settings.ts 执行旧布尔键 → 三态的懒迁移——此处给默认值
   * 会被 updateGlobalSettings 的读改写合并烤进 JSON，污染迁移判定。
   */
  sandboxNetworkPolicy?: 'deny' | 'ask' | 'allow';
  /**
   * v2.5：沙箱工具链目录写入策略。**2026-10-04 随工具链机制整体移除**（硬门控
   * 授权卡取代）：本字段不再被生产消费；存量 JSON 键留存不读不写（同
   * sandboxNetwork 墓碑先例，回滚安全）。
   */
  sandboxToolchainPolicy?: 'deny' | 'allow';
  /** v2.5：可授权写入的工具链目录清单。**2026-10-04 随工具链机制整体移除**：
   * 本字段不再被生产消费；存量 JSON 键留存不读不写。
   */
  sandboxToolchainDirs?: string[];
  /**
   * 沙箱写域策略（2026-11-05 全盘可写 spec §5.1）。读侧只在 kv 有行时透传
   * （缺省 undefined），迁移收敛在 sandbox/settings.ts——此处给默认值会被
   * updateGlobalSettings 读改写合并烤进 JSON，污染迁移判定（sandboxNetworkPolicy 先例）。
   */
  sandboxWritePolicy?: 'confined' | 'full-disk';
  /** 全局权限预设；缺省与非法值由权限存储解析。 */
  permissionMode?: 'read-only' | 'workspace' | 'broad';
  /**
   * 打开外部应用策略（2026-12-24 打开外部应用同意设计 §5.1）：request=需要时询问
   * （默认）/ always=始终允许。读侧只在 kv 有行时透传（缺省 undefined），迁移收敛在
   * sandbox/settings.ts——此处给默认值会被 updateGlobalSettings 读改写合并烤进 JSON，
   * 污染迁移判定（sandboxNetworkPolicy / sandboxWritePolicy 先例）。
   */
  sandboxOpenExternalPolicy?: SandboxOpenExternalPolicy;
  /** v2.5：变更账本 workspace 级 blob 配额（MB，按 1024² 换算）；默认 200。 */
  journalQuotaMb?: number;
  /**
   * 对话周期硬超时（分钟，C1 Task 5，spec 2026-11-22 §5.4）：周期锚点落库时
   * 武装看门狗，到点 endCycle('timeout')（在途链中止 + 挂起等待 cycle_ended
   * 回填 + 锚点闭合）；0=关闭；默认 60。
   */
  cycleHardTimeoutMin?: number;
  /**
   * 文件访问配置（spec 2026-11-11）。读侧只在 kv 有行时透传（缺省 undefined，
   * 缺省语义在 file-io-settings 解析）——此处给默认值会被 updateGlobalSettings
   * 的读改写合并烤进 JSON 污染判定（sandboxNetworkPolicy 先例）。
   */
  fileIo?: {
    mode?: FileIoMode;
    nodePath?: string;
    strictCipherCheck?: boolean;
  };
  /**
   * 主窗口关闭行为（spec 2026-12-29 系统托盘 §5.6）：ask=点关闭弹询问（缺省）/
   * tray=缩回托盘 / quit=直接退出。读侧只在 kv 有行时透传（缺省 undefined，
   * 缺省语义在 close-behavior 的 resolveCloseBehavior 解析）——此处给默认值会被
   * updateGlobalSettings 的读改写合并烤进 JSON（sandboxNetworkPolicy 先例）。
   */
  closeBehavior?: CloseBehavior;
}

// 会话级配置（SessionSettings）与 CRUD 直接转调 sessions repo——单一数据源，
// 避免 crud 层重复一份 settings_json 解析逻辑。
export { getSessionSettings, updateSessionSettings } from '../storage/sessions/repo';
export type { SessionSettings } from '../storage/sessions/repo';

const GLOBAL_KEY = 'global_settings';
/**
 * 工具调用上限默认值（2026-11-09 起 50 → -1 无限）：产品决策——默认不应替用户
 * 设防失控上限，需要限额的用户可显式配置（UI 输入仅接受非负整数，留空=无限，
 * 不再依赖键入 -1）。存量库旧默认痕迹 50 由 migration 075 升级（自定义值不动）。
 * 历史演变：10（初始）→ 50（2026-10-10 走查实测）→ -1（2026-11-09 决策翻转）。
 */
const DEFAULT_MAX_TOOL_CALLS = -1;
const DEFAULT_AUDIT_QUOTA_MB = 100;
/** 变更账本 blob 配额默认值（MB）——导出供 quota 层非法值回退共用（单一事实源） */
export const DEFAULT_JOURNAL_QUOTA_MB = 200;
/** 对话周期硬超时默认值（分钟）——导出供 cycle-lifecycle 消费共用（单一事实源） */
export const DEFAULT_CYCLE_HARD_TIMEOUT_MIN = 60;

/** 读取全局配置；不存在或字段缺失时返回默认值 */
export function getGlobalSettings(): GlobalSettings {
  const db = getDb();
  const row = db.prepare('SELECT value FROM kv_store WHERE key = ?').get(GLOBAL_KEY) as
    | { value: string }
    | undefined;
  // 并发上限存独立单行表（migration v21，D 子系统设计），与 kv_store JSON 老字段分源
  const concurrencyRow = db
    .prepare('SELECT max_concurrent_tasks FROM global_settings WHERE id = 1')
    .get() as { max_concurrent_tasks: number } | undefined;
  const maxConcurrentTasks = concurrencyRow?.max_concurrent_tasks ?? 3;
  if (!row) {
    return {
      maxToolCalls: DEFAULT_MAX_TOOL_CALLS,
      auditQuotaMb: DEFAULT_AUDIT_QUOTA_MB,
      maxConcurrentTasks,
      memoryEnabled: true,
      memoryExtractionEnabled: true,
      sandboxMode: 'strict',
      sandboxNetwork: false,
      journalQuotaMb: DEFAULT_JOURNAL_QUOTA_MB,
      cycleHardTimeoutMin: DEFAULT_CYCLE_HARD_TIMEOUT_MIN,
    };
  }
  const parsed = JSON.parse(row.value) as Partial<GlobalSettings>;
  return {
    maxToolCalls: parsed.maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS,
    auditQuotaMb: parsed.auditQuotaMb ?? DEFAULT_AUDIT_QUOTA_MB,
    defaultChatModel: parsed.defaultChatModel,
    defaultMultimodalModel: parsed.defaultMultimodalModel,
    defaultEmbeddingModel: parsed.defaultEmbeddingModel,
    defaultRerankModel: parsed.defaultRerankModel,
    maxConcurrentTasks,
    memoryEnabled: parsed.memoryEnabled ?? true,
    memoryExtractionEnabled: parsed.memoryExtractionEnabled ?? true,
    sandboxMode: parsed.sandboxMode ?? 'strict',
    sandboxNetwork: parsed.sandboxNetwork ?? false,
    sandboxNetworkPolicy: parsed.sandboxNetworkPolicy,
    sandboxToolchainPolicy: parsed.sandboxToolchainPolicy,
    sandboxToolchainDirs: parsed.sandboxToolchainDirs,
    sandboxWritePolicy: parsed.sandboxWritePolicy,
    permissionMode: parsed.permissionMode,
    sandboxOpenExternalPolicy: parsed.sandboxOpenExternalPolicy,
    journalQuotaMb: parsed.journalQuotaMb ?? DEFAULT_JOURNAL_QUOTA_MB,
    cycleHardTimeoutMin: parsed.cycleHardTimeoutMin ?? DEFAULT_CYCLE_HARD_TIMEOUT_MIN,
    fileIo: parsed.fileIo,
    closeBehavior: parsed.closeBehavior,
  };
}

/** 部分更新全局配置 */
export function updateGlobalSettings(patch: Partial<GlobalSettings>): void {
  const current = getGlobalSettings();
  const merged = { ...current, ...patch };
  const db = getDb();
  db.prepare(
    `INSERT INTO kv_store (key, value, updated_at) VALUES (?, ?, datetime('now'))
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(GLOBAL_KEY, JSON.stringify(merged));
  // 并发上限写独立表（与读侧对称）；仅接受正整数，非法值忽略
  if (typeof patch.maxConcurrentTasks === 'number' && patch.maxConcurrentTasks > 0) {
    db.prepare(
      `UPDATE global_settings SET max_concurrent_tasks = ?, updated_at = datetime('now') WHERE id = 1`,
    ).run(Math.floor(patch.maxConcurrentTasks));
  }
}

/**
 * 解析某会话的有效工具调用上限。
 * 优先级：sessions.settings_json 的 maxToolCalls（非 null）→ global_settings.maxToolCalls（默认 -1 无限）
 */
export function resolveMaxToolCalls(sessionId: string): number {
  const session = getSessionSettings(sessionId);
  if (session.maxToolCalls !== null) return session.maxToolCalls;
  return getGlobalSettings().maxToolCalls;
}
