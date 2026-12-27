// electron/src/main/sandbox/types.ts
// OS 沙箱类型定义（v2.4 重建）。ShellSandboxPolicy 是 platform 无关的策略对象，
// 由 macos.ts / linux.ts 各自渲染成实际隔离参数；SpawnPlan 是 resolveShellSpawn
// 的三态产物，shell-tools.ts 是唯一消费者。
import type { PermissionPathAllow } from './permissions/types';

export interface PolicyProtectionOptions {
  protectedAllowPaths?: PermissionPathAllow[];
  workspaceProtectedPaths?: string[];
  grantWriteAllowPaths?: PermissionPathAllow[];
  ruleWriteAllowPaths?: PermissionPathAllow[];
  ruleWriteDenyPaths?: PermissionPathAllow[];
  hardOperationDenies?: { sysctlWrite: boolean; machPrivTaskPort: boolean };
  ancestorMode?: 'literal';
}

export type SandboxMode = 'strict' | 'permissive';

/** 沙箱写域（2026-11-05 全盘可写 spec §5.3）：confined=workspace+tmp+动态授权（现行，默认安全方向）；full-disk=除 OS 核心目录外全盘可写 */
export type SandboxWritePolicy = 'confined' | 'full-disk';

/** 打开外部应用策略（2026-12-24 设计 §5.1）：request=需要时询问（默认）；always=始终允许 */
export type SandboxOpenExternalPolicy = 'request' | 'always';

/** platform 无关沙箱策略（buildPolicy 产出；所有路径均为 realpath 解析后的绝对路径） */
export interface ShellSandboxPolicy {
  workspaceDir: string;
  homeDir: string;
  tmpDir: string;
  /** 存在于磁盘的敏感路径（~/.ssh 目录、~/.netrc 文件等）；linux 按类型遮盖
   * （目录 --tmpfs / 文件 --ro-bind /dev/null），darwin 用 file-read* deny 规则 */
  sensitiveDirs: string[];
  /** 自启动位置，两种写域下都拒写、不做存在性过滤（2026-12-19 设计 §5.3）；
   * 清单见 policy.ts 的 autostartProtectedPaths */
  protectedConfigPaths: string[];
  protectedConfigAllowPaths: PermissionPathAllow[];
  protectedConfigParentPaths: string[];
  grantWriteAllowPaths: PermissionPathAllow[];
  ruleWriteAllowPaths: PermissionPathAllow[];
  ruleWriteDenyPaths: PermissionPathAllow[];
  projectRulesDir: string;
  projectRulesTargetDir: string;
  ancestorMode: 'literal';
  hardOperationDenies: { sysctlWrite: boolean; machPrivTaskPort: boolean };
  /** protectedWritePaths 各条目的真祖先目录（由那份清单派生，见 policy.ts 的
   * autostartProtectedAncestorDirs）：seatbelt 对每个祖先各渲染一条 literal 写 deny，
   * 堵「把备好的目录改名到父 / 祖先目录上」的落位（2026-12-22 整分支评审 I1）；bwrap 不消费 */
  protectedWriteAncestorDirs: string[];
  networkEnabled: boolean;
  /** 写授权目录（spec 2026-10-03 §6.2）：预置清单 ∪ 动态授权并集——展开归一
   * 后的绝对路径；空数组 = 仅工作空间/tmp 可写（默认安全方向） */
  extraWriteDirs: string[];
  /** 写域（spec 2026-11-05 §5.3）：confined=现行（workspace+tmp+extraWriteDirs）；
   * full-disk=全盘可写除 OS 核心目录（清单见 policy.ts，sensitiveDirs 读遮蔽两态共用） */
  writeScope: SandboxWritePolicy;
  /** 是否允许沙箱内命令请系统在沙箱外打开外部应用（2026-12-24 设计 §5.2「别替沙箱外出面启动」）：
   * false（默认，拒）= darwin 渲染 OPEN_EXTERNAL_DENY_SERVICES 三个 mach-lookup 拒绝规则；
   * true = 用户已同意（设置开关或申请卡），不渲染这三条。Linux 的 buildBwrapArgs 不消费该字段。 */
  allowOpenExternal: boolean;
}

/** resolveShellSpawn 产物：wrapped=OS 隔离 / plain=直跑（带原因 tag）/ blocked=strict 拒绝 */
export type SpawnPlan =
  | { kind: 'wrapped'; shell: string; args: string[]; tag: string; envAdditions: Record<string, string>; cleanupFiles: string[] }
  | { kind: 'plain'; shell: string; args: string[]; tag: string }
  | { kind: 'blocked'; reason: string };
