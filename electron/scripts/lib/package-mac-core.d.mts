// electron/scripts/lib/package-mac-core.d.mts
//
// package-mac-core.mjs 的类型声明（与 .mjs 同目录、同主干名）：
// electron 的 tsconfig.test.json 未开 allowJs，测试经 import 该声明文件取型。
// 内容与 package-mac-core.mjs 的真实具名导出一一对应、不多不少；改动导出时两处同步。

export declare class PackageMacError extends Error {}
export interface GateVerdict {
  G1: boolean;
  G2: boolean;
  G3: boolean;
  reasons: string[];
}
export interface ArtifactPaths {
  appDir: string;
  appPath: string;
  binaryPath: string;
  asarPath: string;
  dmgPath: string;
}
export interface SignatureInfo {
  status: 'signed' | 'adhoc' | 'unsigned';
  identifier: string | null;
}
export declare function resolveVersion(versions: { root: string; electron: string; renderer: string }): string;
export declare function parseProtocolPin(depSpec: string): { pinTag: string; pinVersion: string };
export declare function readProtocolVersion(versionJsSource: string): string | null;
export declare function parseProbeOutput(stdout: string): Record<string, unknown>;
export declare function judgeGates(
  probe: Record<string, unknown>,
  expected: { pinVersion: string; installedProtocol: string | null },
): GateVerdict;
export declare function judgeNativeCheck(
  result: unknown,
  expected: { expectedElectronVersion: string; expectedArch: string },
): { ok: boolean; reasons: string[] };
/** spawnSync 的结果形状（只取 describeNativeCheckSpawnFailure 消费的字段；字段可能为 null） */
export interface NativeCheckSpawnRun {
  status: number | null;
  signal: string | null;
  stdout: string | null;
  stderr: string | null;
}
/** describeNativeCheckSpawnFailure 的步骤配置：前缀必填，修复命令与信号提示可为 null */
export interface NativeCheckStepSpec {
  prefix: string;
  remedy: string | null;
  signalHint: string | null;
}
export declare function describeNativeCheckSpawnFailure(
  run: NativeCheckSpawnRun | null,
  step: NativeCheckStepSpec | null,
): string | null;
/** formatRebuildRemedy 的入参：electron 包目录与当前目录 */
export interface RebuildRemedyOptions {
  electronRoot: string;
  cwd: string;
}
export declare function formatRebuildRemedy(args: RebuildRemedyOptions | null): string;
export declare function checkNodeVersion(nodeVersion: string, nvmrc: string | null): { ok: boolean; message: string };
export declare function artifactPaths(input: {
  version: string;
  arch: string;
  outputDir: string;
  productName: string;
  executableName: string;
}): ArtifactPaths;
export declare function describeSignature(codesignOutput: string): SignatureInfo;
