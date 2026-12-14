// electron/src/main/files/index/file-index-protocol.ts
//
// 后台文件索引子进程（file-index-worker）与宿主管理器（FileIndexManager）之间的 IPC 线协议
// （spec §4.2.1 / §4.2.4 / §4.2.5 & 附录 A R3）。
//
// 约束（momo-boundary-rules：两端同 commit 修改）：
// - 零依赖叶子模块，两端共享；严禁引入 `electron` 运行期依赖。
// - 密文 `.gitignore` 的代理读取直接复用既有 `files/file-io/file-io-bridge.ts` 与
//   `main-bridge.ts` 的 `file-io:req` / `file-io:resp` 协议，本文件不重复定义。
// - worker → host 的消息在 host 侧按「不可信输入」校验形状（`isIndexSearchResult` 等），
//   校验不过一律按失败处理并走降级，绝不把畸形数据透传给界面。

import type { FolderManifestResult, IndexSearchResult } from './workspace-file-index';
import type { EffectiveFileIoMode } from '../file-io/types';

/** 打包门禁 G4 干载环境变量名：值为 `'1'` 时 worker 只做模块加载验证，不启动消息循环 */
export const FILE_INDEX_WORKER_DRY_LOAD_ENV = 'FILE_INDEX_WORKER_DRY_LOAD';

/** 宿主 fork worker 时透传初始文件访问模式（`'direct' | 'proxy'`）的环境变量名 */
export const FILE_INDEX_FILE_IO_MODE_ENV = 'MOMO_FILE_INDEX_FILE_IO_MODE';

/** 未显式传 `channel` 时使用的通道键（同工作空间内无通道请求互相覆盖） */
export const DEFAULT_SEARCH_CHANNEL = 'default';

/** `FileIndexManager.searchNames` 可选参数（与 `file:searchNames` 第 3 参契约对齐） */
export interface FileIndexSearchOptions {
  /** 返回条数上限（缺省由引擎取 200） */
  limit?: number;
  /** 调用渠道标识（`'mention' | 'fileTree'` 等）：同 `(workspaceId, channel)` 新请求覆盖旧请求 */
  channel?: string;
  /** 显式目录范围限定（不含尾斜杠） */
  dirPrefix?: string;
  /** 仅返回工作空间根目录一层（空 `@` 菜单专用，冷启动不等待全量索引） */
  rootOnly?: boolean;
}

// ── Host → Worker ─────────────────────────────────────────────────────────

/** 启动 / 重新激活工作空间索引（已就绪且监听被停时重挂监听并后台双缓冲重建） */
export interface WorkerActivateMsg {
  type: 'activate';
  workspaceId: string;
  rootDir: string;
}

/** 停用工作空间 watcher（保留内存索引供切回秒用） */
export interface WorkerDeactivateMsg {
  type: 'deactivate';
  workspaceId: string;
}

/** 彻底销毁工作空间索引（LRU 淘汰 / 工作空间删除） */
export interface WorkerDisposeMsg {
  type: 'dispose';
  workspaceId: string;
}

/** 模糊路径检索请求 */
export interface WorkerSearchMsg {
  type: 'search';
  requestId: string;
  workspaceId: string;
  /** 仅在 worker 尚无该工作空间索引时用于就地建索引（worker 重启后非活跃工作空间的懒恢复） */
  rootDir: string;
  query: string;
  limit?: number;
  channel: string;
  /** 同 `(workspaceId, channel)` 通道的单调递增序号：序号落后于最新值 = 已被覆盖，直接跳过 */
  channelSeq: number;
  dirPrefix?: string;
  rootOnly?: boolean;
  /** 冷启动最多等待首次扫描的毫秒数（`rootOnly` 不等待） */
  coldWaitMs: number;
}

/** 目录清单请求（索引未就绪时 worker 回 `result: null`，调用方走磁盘兜底） */
export interface WorkerListManifestMsg {
  type: 'list-manifest';
  requestId: string;
  workspaceId: string;
  folderRelPath: string;
  maxEntries: number;
}

/** 内部写操作成功后的即时变更通知 */
export interface WorkerNotifyMutatedMsg {
  type: 'notify-mutated';
  workspaceId: string;
  relPaths: string[];
}

/** 同步文件访问生效模式（切 `proxy` 时 worker 对曾跳过密文 `.gitignore` 的工作空间触发重建） */
export interface WorkerSetFileIoModeMsg {
  type: 'set-file-io-mode';
  mode: EffectiveFileIoMode;
}

/** 优雅关闭：释放全部 watcher 与内存后退出 */
export interface WorkerShutdownMsg {
  type: 'shutdown';
}

export type HostToWorkerMessage =
  | WorkerActivateMsg
  | WorkerDeactivateMsg
  | WorkerDisposeMsg
  | WorkerSearchMsg
  | WorkerListManifestMsg
  | WorkerNotifyMutatedMsg
  | WorkerSetFileIoModeMsg
  | WorkerShutdownMsg;

// ── Worker → Host ─────────────────────────────────────────────────────────

/** 监听器注册完毕后的一次性握手信号 */
export interface WorkerReadyMsg {
  type: 'worker-ready';
}

/** 某工作空间首次全量索引就绪 */
export interface WorkerIndexReadyMsg {
  type: 'index-ready';
  workspaceId: string;
}

export interface WorkerSearchResultMsg {
  type: 'search-result';
  requestId: string;
  ok: boolean;
  /** 因同通道已有更新请求到达而跳过本次检索（不附带 result） */
  superseded?: boolean;
  result?: IndexSearchResult;
  error?: string;
}

export interface WorkerManifestResultMsg {
  type: 'manifest-result';
  requestId: string;
  ok: boolean;
  result?: FolderManifestResult | null;
  error?: string;
}

export type WorkerToHostMessage =
  | WorkerReadyMsg
  | WorkerIndexReadyMsg
  | WorkerSearchResultMsg
  | WorkerManifestResultMsg;

// ── 形状守卫（host 侧消费 worker 消息前的结构校验）────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** 校验 `IndexSearchResult` 线协议形状 */
export function isIndexSearchResult(value: unknown): value is IndexSearchResult {
  if (!isRecord(value)) return false;
  if (!Array.isArray(value.hits)) return false;
  if (typeof value.truncated !== 'boolean') return false;
  if (typeof value.totalMatched !== 'number' || !Number.isFinite(value.totalMatched)) return false;
  if (typeof value.indexing !== 'boolean') return false;
  for (const hit of value.hits) {
    if (!isRecord(hit) || typeof hit.path !== 'string' || typeof hit.isDirectory !== 'boolean') {
      return false;
    }
  }
  return true;
}

/** 校验 `FolderManifestResult` 线协议形状 */
export function isFolderManifestResult(value: unknown): value is FolderManifestResult {
  if (!isRecord(value)) return false;
  if (!Array.isArray(value.entries)) return false;
  if (
    typeof value.totalFiles !== 'number' ||
    !Number.isFinite(value.totalFiles) ||
    typeof value.totalDirs !== 'number' ||
    !Number.isFinite(value.totalDirs)
  ) {
    return false;
  }
  if (typeof value.truncated !== 'boolean') return false;
  return value.entries.every((entry) => typeof entry === 'string');
}
