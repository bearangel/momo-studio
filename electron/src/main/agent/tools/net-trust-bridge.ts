// electron/src/main/agent/tools/net-trust-bridge.ts
//
// 沙箱网络出站策略子进程 IPC 桥（2026-09-13 修订 B 双态化，镜像
// browser-ipc-bridge.ts 结构）。ShellTools 在 runtime 子进程执行，但网络双态
// 策略（deny/allow）的真相源在主进程 settings kv——本桥把查询代理为
// process.send IPC 往返，由主进程 network-trust.handleNetTrustOp 分发：
//   - effective：spawn 前有效网络态（netOn = policy === 'allow'）
// （三态时代的 wait 阻塞询问 op 已随 ask 信任门机制全链下线。）
//
// 线协议（两端同 commit 修改——momo-boundary-rules 生产者消费者成对）：
//   child → main: { type: 'net-trust-op', requestId, op: 'effective', streamSessionId, workspaceId?, consumeOpenOnce? }
//   main → child: { type: 'net-trust-op:result', requestId, ok, payload? | error }
// 2026-12-27 打开外部应用 once 租约：可选 consumeOpenOnce——只有 spawn 前那一次
// effective 查询（prepareShellSpawn）传 true，表示允许主进程消耗一次性命令租约；
// 其它 effective 查询（如审批后刷新 WorkspaceFS）不传，绝不误消耗。字段仅在 true
// 时序列化（缺省 = 不消费，兼容旧主进程 / 旧子进程）。
// v2.5（2026-10-01）：payload 扩展双字段 { netOn, toolchainOn }；请求载荷新增
// 可选 workspaceId（undefined 时省略键——JSON 序列化自然丢，主进程按旧载荷
// 处理：grant 按 false，向后兼容旧子进程）。只加字段，不改既有字段含义。
//
// 错误路径铁律（照抄 browser-ipc-bridge）：
//   - 超时 reject 中文文案并清 pending（防泄漏 + 迟到结果安全 no-op）
//   - process.send 不可用（非 fork 环境，如直跑单测）立即 reject，绝不挂等超时
//   - process.send 必须以方法调用形式发送（真实 Node 读 this.connected——
//     2.0.0 主机验收 P0-1 教训：解构裸调用在严格模式下直接抛错）
import { randomUUID } from 'node:crypto';
import type { SandboxWritePolicy } from '../../sandbox/types';
import type { PermissionPathAllow } from '../../sandbox/permissions/types';

/** 超时中文文案（同时覆盖「主进程未接线」情形——两态对子进程不可区分） */
const TIMEOUT_MESSAGE = '网络策略 IPC 无响应（主进程未接线或超时）';

/** process.send 缺失文案（非 fork 环境直接跑 runtime-entry / 直跑工具单测的场景） */
const NO_SEND_MESSAGE = '网络策略 IPC 不可用（process.send 缺失：非 fork 子进程环境）';

/** effective op 超时档（主进程同步计算，60s 远超所需；仅防主进程卡死） */
const EFFECTIVE_BRIDGE_TIMEOUT_MS = 60_000;

/** spawn 前有效网络态（主进程双态策略单点判定的镜像产物） */
export interface EffectiveNetworkDecision {
  netOn: boolean;
  /** 通用写授权目录（spec 2026-10-03 §6.1）：主进程 session ∪ workspace 两层合成；
   * 旧主进程应答缺该字段时按 [] 兜底（两端混跑安全） */
  extraDirs: string[];
  /** 写域（spec 2026-11-05 §5.5）：旧主进程应答缺键/脏值按 'confined' 兜底——
   *  混跑安全方向铁律：缺字段绝不放大写域 */
  writePolicy: SandboxWritePolicy;
  /** 打开外部应用有效态（2026-12-24 设计 §5.3）：请求侧无此字段，由 requestEffectiveNetwork
   *  按 payload.openExternal === true 规范化后恒填布尔；旧主进程应答缺键/脏值 → false
   *  （宁可打不开，不可默认放行）。类型上可选避免既有测试夹具逐个补字段；消费方一律 === true 判定。 */
  openExternal?: boolean;
  protectedAllowPaths?: PermissionPathAllow[];
  grantWriteAllowPaths?: PermissionPathAllow[];
  workspaceProtectedPaths?: string[];
  ruleWriteAllowPaths?: PermissionPathAllow[];
  ruleWriteDenyPaths?: PermissionPathAllow[];
}

function normalizePaths(value: unknown): PermissionPathAllow[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is PermissionPathAllow => typeof item === 'object' && item !== null
    && typeof item.path === 'string' && item.path.length > 0 && !item.path.includes('\0')
    && (item.match === 'exact' || item.match === 'subtree'));
}

interface PendingEntry {
  readonly resolve: (payload: unknown) => void;
  readonly reject: (err: Error) => void;
  readonly timer: NodeJS.Timeout;
}

/** requestId → 在途请求（进程级单例——每 op 一个随机 UUID，真实唯一） */
const pending = new Map<string, PendingEntry>();

/**
 * 发送一次 net-trust-op 并等待应答。requestId 单点生成（randomUUID）沿线透传——
 * 主进程应答按 requestId 原样回带，任何一跳重新生成 ID 都会断链。
 */
function sendNetTrustOp(
  op: 'effective',
  payload: { streamSessionId: string; workspaceId?: string; consumeOpenOnce?: boolean },
  timeoutMs: number,
): Promise<unknown> {
  return new Promise<unknown>((resolve, reject) => {
    if (typeof process.send !== 'function') {
      reject(new Error(NO_SEND_MESSAGE));
      return;
    }
    const requestId = randomUUID();
    const timer = setTimeout(() => {
      pending.delete(requestId);
      reject(new Error(TIMEOUT_MESSAGE));
    }, timeoutMs);
    timer.unref?.();
    pending.set(requestId, { resolve, reject, timer });
    try {
      process.send({ type: 'net-trust-op', requestId, op, ...payload });
    } catch (err) {
      const entry = pending.get(requestId);
      if (entry) {
        clearTimeout(entry.timer);
        pending.delete(requestId);
      }
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

/**
 * spawn 前查询有效网络态（每条 bash 命令一次往返——IPC 开销远小于进程 spawn 本身）。
 * v2.5：可选 workspaceId——会话级工具链 grant 的键控 ID（跨模块 ID 单点透传，
 * 来自 ToolContext.workspaceId）；undefined 时省略键，主进程按旧载荷处理。
 * 2026-12-27：options.consumeOpenOnce 仅 spawn 调用方传 true（消耗 once 打开外部应用
 * 租约）；缺省 / false 时请求载荷不带该键，旧调用方两参形式零改动。
 */
export function requestEffectiveNetwork(
  streamSessionId: string,
  workspaceId?: string,
  options?: { consumeOpenOnce?: boolean },
): Promise<EffectiveNetworkDecision> {
  const payload: { streamSessionId: string; workspaceId?: string; consumeOpenOnce?: boolean } = {
    streamSessionId,
    workspaceId,
  };
  if (options?.consumeOpenOnce === true) payload.consumeOpenOnce = true;
  // 应答规范化（两端混跑安全）：旧主进程应答缺 extraDirs / 布尔字段异常时兜底
  return sendNetTrustOp('effective', payload, EFFECTIVE_BRIDGE_TIMEOUT_MS)
    .then((payload) => {
      const p = payload as Partial<EffectiveNetworkDecision>;
      return {
        netOn: p.netOn === true,
        extraDirs: Array.isArray(p.extraDirs)
          ? p.extraDirs.filter((d): d is string => typeof d === 'string')
          : [],
        writePolicy: p.writePolicy === 'full-disk' ? 'full-disk' : 'confined',
        // 打开外部应用（2026-12-24 设计 §5.3）：两端混跑安全——旧主进程应答缺键 → false；
        // 只有严格布尔 true 才算允许（脏值如字符串 'true' 一律按关）
        openExternal: p.openExternal === true,
        protectedAllowPaths: normalizePaths(p.protectedAllowPaths),
        grantWriteAllowPaths: normalizePaths(p.grantWriteAllowPaths),
        workspaceProtectedPaths: Array.isArray(p.workspaceProtectedPaths) ? p.workspaceProtectedPaths.filter((d): d is string => typeof d === 'string' && d.length > 0 && !d.includes('\0')) : [],
        ruleWriteAllowPaths: normalizePaths(p.ruleWriteAllowPaths),
        ruleWriteDenyPaths: normalizePaths(p.ruleWriteDenyPaths),
      };
    });
}

/**
 * 消费主进程应答（runtime-entry 的 taskMessageListener 分发到此）。按 requestId
 * 派发到 pending 表；ok=false 时 new Error(message)。未知 requestId（迟到 / 重复 /
 * 跨桥残留）静默忽略——不崩不误伤在途请求。
 */
export function handleNetTrustOpResult(msg: unknown): void {
  if (typeof msg !== 'object' || msg === null) return;
  const m = msg as { type?: string; requestId?: unknown; ok?: boolean; payload?: unknown; error?: string };
  if (m.type !== 'net-trust-op:result' || typeof m.requestId !== 'string') return;
  const entry = pending.get(m.requestId);
  if (!entry) return;
  clearTimeout(entry.timer);
  pending.delete(m.requestId);
  if (m.ok) {
    entry.resolve(m.payload);
  } else {
    entry.reject(new Error(typeof m.error === 'string' ? m.error : TIMEOUT_MESSAGE));
  }
}
