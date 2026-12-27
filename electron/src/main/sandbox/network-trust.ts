// electron/src/main/sandbox/network-trust.ts
//
// 沙箱网络出站策略——子进程 IPC 查询的主进程对端（2026-09-13 修订 B + 2026-10-01 v2.5）。
// 三态时代的 ask 信任门机制（sessionGrants / 阻塞等待表 / 三值应答 / 超时
// 收敛 / 信任卡推送）已全链下线：真机体验存在结构性天花板——事后文本鉴定
// 永远漏检（用户 echo 的任意格式不可枚举），阻塞等待卡在无人值守场景必然
// 超时按拒绝收敛，等效于变相 deny。现行有效网络态 = settings kv 双态策略
// 单点判定：netOn = (networkPolicy === 'allow')。
//
// v2.5 工具链授权已移除（2026-10-04，机制随硬门控授权卡下线）；2026-10-03
// 通用写授权（spec §6.1）：effective payload 为 { netOn, extraDirs } 两字段。
// extraDirs = 会话 ∪ 工作空间 两层授权目录（write-grant KV），sessionId
// 由主进程从请求载荷 streamSessionId 经 messages 表映射（子进程请求零改动）；
// 会话归属优先；无归属时回退请求载荷的 workspaceId。
//
// 本模块保留 effective 单 op 的子进程桥对端（线协议名与 op 名不变——线协议
// 铁律：只删字段需两端同 commit，本仓库单仓双端同发）：ShellTools 在 runtime
// 子进程执行，策略读取必须代理回主进程（子进程不可见 DB 单例）。
//
// 2026-12-24 打开外部应用同意（设计 §5.1/§5.3）：effective 载荷新增 openExternal。
// 有效态单一判定点按全局规则、会话授权与工作空间授权求值。
import { getSandboxSettings } from './settings';
import type { SandboxWritePolicy } from './types';
import { getGrantedDirs } from './write-grant';
import { isOpenExternalAllowed } from './open-state';
import { consumeOnceOpenExternal } from './permissions/service';
import { resolveStreamOwner } from '../storage/messages/repo';
import { getSession } from '../storage/sessions/repo';
import { getWorkspace } from '../workspace/crud';
import os from 'node:os';
import path from 'node:path';
import { canonicalPath } from './permissions/canonical-path';
import { foldForCompare, isHardForbiddenPath } from './permissions/hard-boundaries';
import { protectedConfigEntries, resolveWorkspaceGitProtectedPaths } from './permissions/protected-configs';
import { listSessionGrants, listWorkspaceGrants, readUserRulesDoc } from './permissions/store';
import type { PermissionPathAllow } from './permissions/types';

export type { NetworkPolicy } from './settings';
export type { SandboxWritePolicy } from './types';

interface NetTrustOpMsg {
  type: 'net-trust-op';
  requestId: string;
  op: 'effective';
  streamSessionId: string;
  /** v2.5：可选 workspaceId——动态授权按该键查表；缺省按空（向后兼容旧子进程） */
  workspaceId?: string;
  /** 2026-12-27：可选——仅 spawn 前那次 effective 查询传 true 才消耗 open_external once 租约 */
  consumeOpenOnce?: boolean;
}

export type NetTrustOpResult =
  | {
      ok: true;
      payload: {
        netOn: boolean;
        extraDirs: string[];
        writePolicy: SandboxWritePolicy;
        openExternal: boolean;
        protectedAllowPaths: PermissionPathAllow[];
        grantWriteAllowPaths: PermissionPathAllow[];
        workspaceProtectedPaths: string[];
        ruleWriteAllowPaths: PermissionPathAllow[];
        ruleWriteDenyPaths: PermissionPathAllow[];
      };
    }
  | { ok: false; error: string };

function parseNetTrustOpMsg(msg: unknown): NetTrustOpMsg | null {
  if (typeof msg !== 'object' || msg === null) return null;
  const m = msg as Partial<NetTrustOpMsg>;
  if (m.type !== 'net-trust-op') return null;
  if (typeof m.requestId !== 'string' || m.requestId === '') return null;
  if (m.op !== 'effective') return null;
  if (typeof m.streamSessionId !== 'string' || m.streamSessionId === '') return null;
  // workspaceId 可选——缺省/非字符串一律视为未传（向后兼容旧子进程载荷）
  if (m.workspaceId !== undefined && typeof m.workspaceId !== 'string') return null;
  // consumeOpenOnce 可选布尔（缺省 = 不消耗；旧子进程载荷兼容）
  if (m.consumeOpenOnce !== undefined && typeof m.consumeOpenOnce !== 'boolean') return null;
  return m as NetTrustOpMsg;
}

/**
 * 子进程 op 统一路由（永不抛异常——失败统一 { ok:false, error } 序列化回子进程）。
 * effective：spawn 前有效态查询，单点判定 netOn = (networkPolicy === 'allow')，
 * extraDirs = 会话 ∪ 工作空间 两层授权目录合成。
 * 设置读取失败（DB 异常等）降级 ok:false——子进程 shell-tools 自有回退路径，
 * 绝不因策略查询挂死 bash 主路径。
 */
export async function handleNetTrustOp(msg: unknown): Promise<NetTrustOpResult> {
  const parsed = parseNetTrustOpMsg(msg);
  if (parsed === null) {
    return { ok: false, error: 'net-trust-op 载荷形状非法（需 type/requestId/op=effective/streamSessionId）' };
  }
  try {
    const settings = getSandboxSettings();
    const netOn = settings.networkPolicy === 'allow';
    // extraDirs（spec §6.1）：streamSessionId → 聊天会话映射在主进程单点解析
    //（子进程请求载荷零改动）。roll 语义（终审 I1）+ 子链语义（2026-10-15
    // P1-3 修复）：流族 = base + #roll 取最新行，且**不排除子链行**——
    // resolveStreamOwner 对 dispatch 子链流也能解出 sessionId，子链的 covered
    // 轮询才能查到 session 层授权（旧 getLatest 对子链恒 null → 授权了也白授）。
    let sessionId: string | null = null;
    let workspaceId = parsed.workspaceId ?? null;
    try {
      const owner = resolveStreamOwner(parsed.streamSessionId);
      sessionId = owner?.sessionId ?? null;
      if (sessionId) workspaceId = getSession(sessionId)?.workspaceId ?? owner?.workspaceId ?? workspaceId;
    } catch {
      sessionId = null;
    }
    // extraDirs 两层合成（2026-10-04 修订：v2.5 预置层随工具链机制移除，自
    // hard-gate §4.1 的三层合成回退两层——会话 ∪ 工作空间。授权卡按实际
    // 被拦目录授权，预置机制无存在必要）。字段形状不变。
    const workspaceDir = workspaceId ? getWorkspace(workspaceId)?.directoryPath : undefined;
    const workspaceProtectedPaths = workspaceDir ? resolveWorkspaceGitProtectedPaths(workspaceDir) : [];
    const home = canonicalPath(os.homedir());
    const entries = protectedConfigEntries(home, workspaceProtectedPaths);
    const isProtectedTarget = (target: string): boolean => entries.some((entry) => {
      const root = foldForCompare(canonicalPath(entry.path));
      const candidate = foldForCompare(target);
      return candidate === root || (entry.match === 'subtree' && candidate.startsWith(`${root}${path.sep}`));
    });
    const protectedAllowPaths: PermissionPathAllow[] = [];
    const grantWriteAllowPaths: PermissionPathAllow[] = [];
    const ruleWriteAllowPaths: PermissionPathAllow[] = [];
    const ruleWriteDenyPaths: PermissionPathAllow[] = [];
    const normalized = (raw: string): string => canonicalPath(raw === '~' ? home : raw.startsWith('~/') ? path.join(home, raw.slice(2)) : path.isAbsolute(raw) ? raw : path.resolve(workspaceDir ?? home, raw));
    const add = (list: PermissionPathAllow[], item: PermissionPathAllow): void => {
      if (!list.some((old) => old.path === item.path && old.match === item.match)) list.push(item);
    };
    const grants = [...(sessionId ? listSessionGrants(sessionId) : []), ...(workspaceId ? listWorkspaceGrants(workspaceId) : [])];
    for (const grant of grants) {
      if (grant.resource.kind !== 'file_write') continue;
      const target = normalized(grant.resource.path);
      if (isHardForbiddenPath(target, 'write', { home, workspaceDir })) continue;
      if (isProtectedTarget(target)) add(protectedAllowPaths, { path: target, match: grant.match ?? 'exact' });
      else if ((grant.match ?? 'exact') === 'exact') add(grantWriteAllowPaths, { path: target, match: 'exact' });
    }
    for (const rule of readUserRulesDoc().rules) {
      if (rule.type !== 'file' || rule.op !== 'write' || rule.effect === 'ask' || rule.path.includes('*')) continue;
      const target = normalized(rule.path);
      if (isHardForbiddenPath(target, 'write', { home, workspaceDir })) continue;
      const item: PermissionPathAllow = { path: target, match: rule.match ?? 'exact' };
      if (rule.effect === 'deny') add(ruleWriteDenyPaths, item);
      else if (isProtectedTarget(target)) add(protectedAllowPaths, item);
      else add(ruleWriteAllowPaths, item);
    }
    // 通配规则无法安全翻译为 Seatbelt 路径过滤器，仅在工具层求值。
    const extraDirs = getGrantedDirs(sessionId, workspaceId).filter((dir) => !isProtectedTarget(normalized(dir)));
    // 优先采用真实会话的工作空间；无会话归属时兼容请求载荷中的工作空间。
    // 「只这一次」租约只在 spawn 前那一次 effective 查询（consumeOpenOnce === true）
    // 时查询即消费（对应下一条 bash spawn；无会话不参与也不消耗）；审批后的刷新查询
    // 不带该标志，绝不误消耗。即便同时存在持久 allow 也先消费一次租约。
    const once =
      sessionId !== null && parsed.consumeOpenOnce === true
        ? consumeOnceOpenExternal(sessionId)
        : false;
    const openExternal = isOpenExternalAllowed(sessionId, workspaceId) || once;
    // writePolicy（spec §5.5 写域过桥）：settings 单点下行，子进程桥规范化兜底 confined
    return { ok: true, payload: { netOn, extraDirs, writePolicy: settings.writePolicy, openExternal, protectedAllowPaths, grantWriteAllowPaths, workspaceProtectedPaths, ruleWriteAllowPaths, ruleWriteDenyPaths } };
  } catch (err) {
    return { ok: false, error: `网络策略读取失败: ${err instanceof Error ? err.message : String(err)}` };
  }
}
