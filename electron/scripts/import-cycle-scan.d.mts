// electron/scripts/import-cycle-scan.d.mts
//
// import-cycle-scan.mjs 的类型声明（与 .mjs 同目录、同主干名）：electron 的
// tsconfig.test.json 未开 allowJs，测试经 import 该声明文件取型（先例：
// scripts/lib/package-mac-core.d.mts）。内容与 .mjs 的真实具名导出一一对应、不多不少；
// 改动导出时两处同步。

/** 一条环内有向边（两端点都在同一个环里）；from / to 为仓库根相对路径 */
export interface ImportCycleEdge {
  from: string;
  to: string;
  /** 说明符原文（如 '../agent/foo'） */
  spec: string;
  /** 该条 import / re-export 语句的原文（空白压成单空格） */
  text: string;
}

/** 一个环（规模 > 1 的强连通分量）：members 升序；edges 按 from / to 升序 */
export interface ImportCycle {
  members: string[];
  edges: ImportCycleEdge[];
}

/** 扫描结果：cycles 按规模降序、同规模按首成员路径升序 */
export interface ImportCycleScanResult {
  fileCount: number;
  cycles: ImportCycle[];
}

export interface ScanImportCyclesOptions {
  /** 缺省 = 仓库根下的 electron/src/main */
  srcDir?: string;
  /** 相对路径的基准；缺省 = 仓库根 */
  repoRoot?: string;
}

export interface CliArgsOk {
  ok: true;
  /** --watch 的关注清单（逐项去空白、空项剔除）；没给 --watch 时为 null */
  watch: string[] | null;
  /** 是否带 --baseline */
  baseline: boolean;
}

export interface CliArgsUsageError {
  ok: false;
  /** 用法错误的退出码，恒为 2 */
  code: 2;
  message: string;
}

export type CliArgs = CliArgsOk | CliArgsUsageError;

export declare const REPO_ROOT: string;
export declare const SRC_DIR: string;
export declare function scanImportCycles(options?: ScanImportCyclesOptions): ImportCycleScanResult;
export declare function parseCliArgs(argv: readonly string[]): CliArgs;
