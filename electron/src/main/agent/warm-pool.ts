// electron/src/main/agent/warm-pool.ts
//
// 预启动 runtime 池——消除 spawn 延迟。每个 agent 维护 K 个待命 runtime，
// acquire 时直接拿出可用 runtime，跳过冷启动成本。
//
// 设计要点：
//   - warm(agentId)：预 spawn poolSize 个 runtime 入池（启动时调用）
//   - acquire(agentId)：从池中取一个；池空时立即 spawn（fallback）；
//     弹出的条目先做健康检查（connected && exitCode === null），死亡的丢弃重取
//   - acquire 后异步触发 replenish，把池补回到 poolSize（不等候）
//   - evict(agentId, child)：子进程退出时从池中剔除僵尸条目（C2 清理链入口）
//   - release()：v1 销毁该 runtime（不复用）；v2 可改为重置 + 归还
//   - releaseResident(agentId, rt)：归还为常驻（不 kill，acquire 优先复用，
//     上限 RESIDENT_CAP / 10min 空闲回收，spec §4.1/§4.2）；并发回合可共用同一
//     常驻条目（借用计数，2026-12-02 设计 D16）——最后一个借者归还才武装空闲
//     计时器、才按代际销毁
//   - destroyAll()：进程退出或测试结束时清理所有 runtime（终态——之后不再孵化/外发）
//   - reconfigure()：配置代际换芯（2026-12-02 设计 §3.1）——同步抬代际，清空闲
//     旧代际条目，后台补预热；在跑回合借走的旧代际子进程归还时按代际销毁
//
// 并发安全（C4 修复）：
//   - warm() 用 per-agentId in-flight Promise 去重——两个并发调用共享同一次
//     填充，不会各自 spawn 一批后 pools.set 相互覆盖（旧实现后写者胜出，
//     先 spawn 的一批子进程成为永不 kill 的孤儿）
//   - warm 循环内每 push 一条立即写回 Map——spawn 中途抛错时已产出的
//     子进程仍在池中可达（destroyAll 可回收），不再泄漏
//
// 性能：spawn 一次通常 200-500ms（fork + DB 加载），WarmPool 把这个开销
// 摊到 idle 阶段，acquire 时 < 1ms 返回。异步 replenish 不会阻塞调用方。

import type { ChildProcess } from 'node:child_process';
import { logger } from '../logger';

/** 池中待命的 runtime——含子进程句柄 + 启动时间戳 + 归属 agentId */
export interface WarmRuntime {
  child: ChildProcess;
  spawnedAt: number;
  agentId: string;
  /** 配置代际：spawn 开始时从池的当前代际捕获（2026-12-02 设计 §3.1 规则 1） */
  generation: number;
}

/** WarmPool 构造选项 */
export interface WarmPoolOpts {
  /** 每个 agent 池大小；缺省 = 1 */
  poolSize?: number;
  /** spawn 注入——调用方实现实际的 fork/spawn 逻辑（便于测试 mock） */
  spawn: (agentId: string) => Promise<ChildProcess>;
}

/** 默认池大小——K=1（调度线性化 spec §4.2）：任务期常驻消灭了每回合 spawn，
 *  池仅对冲「新链首次派发」的冷启动（Windows 实测单次 ~11s）；K=2 时代
 *  的双份空闲内存让位给常驻工作集。 */
const DEFAULT_POOL_SIZE = 1;

/** 常驻上限（spec §4.2）：按常驻进程计数；超限降级销毁（实施裁定 1） */
export const RESIDENT_CAP = 4;
/** 常驻空闲超时（spec §4.2）：10min 无事件优雅回收 */
const RESIDENT_IDLE_MS = 10 * 60_000;

/**
 * 子进程健康判定：IPC 通道仍在 + 尚未退出（fresh fork 的 child 的
 * exitCode 为 null；退出后 exitCode 变为数字且 connected 变 false）。
 */
function isChildAlive(child: ChildProcess): boolean {
  return child.connected === true && child.exitCode === null;
}

/**
 * WarmPool——为每个 agentId 维护一组预启动 runtime。
 *
 * 线程安全：v1 设计为单进程主线程使用，未加锁。
 * 跨 agentId 隔离：每个 agentId 独立池（Map 键）。
 */
export class WarmPool {
  private readonly poolSize: number;
  private readonly spawn: (agentId: string) => Promise<ChildProcess>;
  /** agentId → 该 agent 的 warm runtime 池 */
  private readonly pools = new Map<string, WarmRuntime[]>();
  /** agentId → 进行中的 warm 填充 Promise（C4：并发 warm 去重） */
  private readonly warming = new Map<string, Promise<void>>();
  /** agentId → 常驻 runtime 条目（spec §4.1：releaseResident 入表，acquire 优先复用）。
   *  borrowCount = 该条目当前被几个在跑回合借出（2026-12-02 设计 D5 / D16：借出计数
   *  而非布尔——并发回合可共用同一常驻子进程，最后一个借者归还时才重武装空闲计时器
   *  / 才允许按代际销毁）。借出条目保留在表里（既有锁语义不变），reconfigure 据此
   *  跳过、不杀在跑回合的子进程；release / evict / 空闲超时整体移除条目时计数随之消失 */
  private readonly residents = new Map<
    string,
    { runtime: WarmRuntime; timer: NodeJS.Timeout; borrowCount: number }
  >();
  /** 常驻空闲超时（测试注入用 setResidentIdleMs 缩短） */
  private residentIdleMs = RESIDENT_IDLE_MS;
  /** 当前配置代际——reconfigure() 抬升；每个条目按 spawn 开始时的代际标记（规则 1） */
  private generation = 0;
  /** 终态标记——destroyAll() 置真；终态池不再孵化 / 外发（2026-12-02 设计 §3.1 规则 5） */
  private disposed = false;

  constructor(opts: WarmPoolOpts) {
    this.poolSize = opts.poolSize ?? DEFAULT_POOL_SIZE;
    this.spawn = opts.spawn;
  }

  /** 当前代际（测试可读） */
  get currentGeneration(): number {
    return this.generation;
  }

  /** 是否已 dispose（`destroyAll()` 之后恒真；测试可读） */
  get isDisposed(): boolean {
    return this.disposed;
  }

  /**
   * 启动时为指定 agent 预 spawn poolSize 个 runtime。
   * 已存在的池不会被重置（重复调用是幂等的——补到 poolSize 为止）。
   *
   * 并发去重（C4）：同一 agentId 的并发调用共享同一个 in-flight Promise，
   * 总 spawn 次数收敛到「缺口数」而非「缺口数 × 并发数」。
   */
  async warm(agentId: string): Promise<void> {
    if (this.disposed) return; // 终态池（规则 5）：不再孵化新子进程
    const inFlight = this.warming.get(agentId);
    if (inFlight) return inFlight;

    const fill = (async (): Promise<void> => {
      const pool = this.pools.get(agentId) ?? [];
      const need = this.poolSize - pool.length;
      if (need <= 0) return;
      // 规则 1（设计 §3.1）：代际在 spawn 开始时捕获——reconfigure 抬代际后，
      // 在途预热子进程即便晚于自增才孵出，也带旧代际标记（reconfigure 等在途
      // warming 落定后统一清掉，不会漏）
      const gen = this.generation;
      // 并发 spawn（2026-11-09 Windows 性能修复）：原实现 while + await 串行，
      // 每个 runtime 子进程 boot 的墙钟线性叠加（实测单次 ~11s ⇒ 池预热 22s+）。
      // 并发填充后墙钟 ≈ 最慢一个子进程。
      // allSettled 而非 all：部分失败时已产出的子进程仍要入池（否则成为永不
      // kill 的孤儿——C4 泄漏防护），失败原因在填充结束后原样抛出。
      const results = await Promise.allSettled(
        Array.from({ length: need }, () => this.spawn(agentId)),
      );
      if (this.disposed) {
        // 规则 5：await 之后复核 disposed——池已终态时晚到的 child 立即 kill、
        // 不入池；静默 resolve（池已丢弃，spawn 失败原因无人关心）
        for (const r of results) {
          if (r.status === 'fulfilled') {
            try {
              r.value.kill();
            } catch {
              // 忽略——见 release()
            }
          }
        }
        return;
      }
      // await 之后重读在册数组：期间 reconfigure / evict 可能已用过滤后的新数组
      // 覆盖 Map（pools.set）——继续写捕获时的旧引用会把已清掉的条目「复活」回
      // 池中（2026-12-02 设计 §6「旧代际子进程泄漏」防线）
      const live = this.pools.get(agentId) ?? [];
      for (const r of results) {
        if (r.status !== 'fulfilled') continue;
        live.push({ child: r.value, spawnedAt: Date.now(), agentId, generation: gen });
        // 每产出一条立即写回 Map：spawn 中途抛错时已产出的子进程
        // 仍留在池中（destroyAll 可达），不产生孤儿
        this.pools.set(agentId, live);
      }
      const failed = results.find((r) => r.status === 'rejected');
      if (failed) throw (failed as PromiseRejectedResult).reason;
    })();

    this.warming.set(agentId, fill);
    try {
      await fill;
    } finally {
      // 失败也移除 in-flight 记录——下次 warm/replenish 可重试
      this.warming.delete(agentId);
    }
  }

  /**
   * 取一个 warm runtime——池中有则 pop，无则立即 spawn（不预热优化）。
   *
   * 健康检查（C4 修复）：弹出的条目若已死亡（IPC 断开 / 已退出）则丢弃，
   * 继续弹下一条；池中全部死亡或为空时走冷启动 spawn 兜底。
   * 调用后异步触发 replenish 把池补回 poolSize，调用方无需等待。
   */
  async acquire(agentId: string): Promise<WarmRuntime> {
    if (this.disposed) throw new Error('WarmPool 已销毁'); // 规则 5：终态池不外发任何子进程
    const resident = this.residents.get(agentId);
    if (resident) {
      if (!isChildAlive(resident.runtime.child)) {
        // 死亡常驻（exit 事件投递窗口竞态——evict 尚未跑到）：丢弃条目，
        // 落到池/冷启动路径，与池路径「绝不外发死亡子进程」不变量对齐
        clearTimeout(resident.timer);
        this.residents.delete(agentId);
        logger.warn('WarmPool 丢弃已死亡的常驻 runtime（acquire 健康检查）', {
          agentId,
          pid: resident.runtime.child.pid,
        });
      } else if (resident.runtime.generation !== this.generation) {
        // 规则 2：旧代际且仍在借（borrowCount > 0）——只跳过、不销毁、不外发
        //（在跑回合正在用这个子进程）；条目保留在表，最后一个借者归还时
        // releaseResident 按代际销毁（设计 §6「reconfigure 误杀在跑回合」防线）
        if (resident.borrowCount === 0) {
          // 规则 2：旧代际且无人借——销毁并跳过（配置已过时，绝不外发）
          clearTimeout(resident.timer);
          this.residents.delete(agentId);
          this.release(resident.runtime);
          logger.warn('WarmPool 丢弃旧代际常驻 runtime（acquire 只发当前代际）', {
            agentId,
            pid: resident.runtime.child.pid,
          });
        }
      } else {
        // 常驻复用（终审 C1 / 设计 D16）：借出只 +1 并解除空闲计时，**不重新武装**
        // ——计时器的唯一武装点是 releaseResident 里「最后一个借者归还」那一刻。
        // 回合借出期间无刷新点，重武装会让活跃回合 >10min 时被父侧 SIGTERM 误杀
        //（runtime-entry 无 SIGTERM handler → handleChildExit(null) → infra_crash
        // 判死），重新制造本 spec 要消灭的假失败。并发回合共用同一常驻子进程是
        // 既有行为：谁最后归还谁负责重武装 / 按代际销毁。「借出后永不归还」的泄漏
        // 由 destroyAll/evict 兜底（已在案）。不 replenish：常驻本身已消除本 agent
        // 的 spawn 延迟
        clearTimeout(resident.timer);
        resident.borrowCount += 1; // 规则 3 / D16：借出计数——reconfigure 据此跳过
        return resident.runtime;
      }
    }
    const pool = this.pools.get(agentId) ?? [];
    while (pool.length > 0) {
      const rt = pool.pop()!;
      this.pools.set(agentId, pool);
      if (isChildAlive(rt.child)) {
        if (rt.generation !== this.generation) {
          // 规则 2：旧代际预热条目——销毁并跳过（新代际照旧），绝不外发
          this.release(rt);
          logger.warn('WarmPool 丢弃旧代际 warm runtime（acquire 只发当前代际）', {
            agentId,
            pid: rt.child.pid,
          });
          continue;
        }
        this.replenishAsync(agentId);
        return rt;
      }
      // 僵尸池条目（子进程已退出但未被 evict）——丢弃，绝不外发死亡子进程
      logger.warn('WarmPool 丢弃已死亡的 warm runtime（acquire 健康检查）', {
        agentId,
        pid: rt.child.pid,
      });
    }
    // 池空：fallback 立即 spawn（cold start；acquirer 自己承担延迟）
    // 规则 1：代际在 spawn 开始时捕获——换配置后在途的冷启动 child 也带正确代际
    const gen = this.generation;
    const child = await this.spawn(agentId);
    if (this.disposed) {
      // 规则 5：await 之后复核 disposed——晚到的 child 立即 kill，绝不外发
      try {
        child.kill();
      } catch {
        // 忽略——见 release()
      }
      throw new Error('WarmPool 已销毁');
    }
    const rt: WarmRuntime = { child, spawnedAt: Date.now(), agentId, generation: gen };
    this.replenishAsync(agentId);
    return rt;
  }

  /**
   * 归还 runtime。v1 直接销毁；v2 可在此重置 runtime 内部状态后归还池。
   * 实现策略：
   *   - 销毁路径 catch 异常（子进程可能已退出）
   *   - 不主动等子进程退出——上层拿到 rt 后立即可用，销毁是后台清理
   */
  release(runtime: WarmRuntime): void {
    // 幂等：runtime 已入常驻表时先移除条目再 kill（防 kill 竞态残留——
    // 空闲超时回调与上层显式销毁都可能走到这里）
    const resident = this.residents.get(runtime.agentId);
    if (resident && resident.runtime === runtime) {
      clearTimeout(resident.timer);
      this.residents.delete(runtime.agentId);
    }
    try {
      runtime.child.kill();
    } catch {
      // 子进程已退出或 kill 失败——v1 静默忽略
    }
  }

  /**
   * 归还为常驻（spec §4.1）：不 kill，入 residents 表并武装空闲超时计时器；
   * 下次同 agent 的 acquire 直接复用。表已满 RESIDENT_CAP 时降级为
   * release 销毁（实施裁定 1：保内存上限，续跑靠冷启动 + history_prefix）。
   *
   * 多借语义（2026-12-02 设计 D16）：并发回合可共用同一个常驻条目，acquire 每借出
   * 一次计数 +1。归还时若归还的正是当前常驻条目且还有别的借者（计数 > 1）→ 只 −1
   * 后返回：**不**重武装空闲计时器（还有回合在用它）、**不**销毁；最后一个借者归还
   * （减到 0）时才走下面的代际判定 / 入表武装。计数不单独复位——条目被整体移除
   * （release / evict / destroyAll / 空闲超时）时它随条目一起消失。
   *
   * 覆盖归还（同 agentId 已有别的 runtime 的条目）：条目仍有借者时**不顶掉**——本次
   * 归还的进程直接销毁、不入常驻，有借者的条目留给最后一个借者归还时处置（设计
   * 附录 A 已知限制第一条）；无借者时旧条目整条销毁（修复波 M10——改前「摘表不
   * 杀」会把旧子进程留成孤儿：条目已摘、空闲计时器随之消失，空闲窗内再无回收路
   * 径）、新 runtime 入表。
   */
  releaseResident(agentId: string, runtime: WarmRuntime): void {
    // 终态池不再接收归还（规则 5）：在跑回合越过 destroyAll 归还的子进程直接
    // 销毁、不入表，防孤儿（两表已清空，任何路径都不会再读它）
    if (this.disposed) {
      this.release(runtime);
      return;
    }
    // 规则 4 / D16：同一常驻条目的多借归还——计数仍 > 0 时只 −1，不武装、不杀
    const current = this.residents.get(agentId);
    if (current && current.runtime === runtime && current.borrowCount > 1) {
      current.borrowCount -= 1;
      return;
    }
    // 规则 4（设计 §3.1）：旧代际 runtime 归还即销毁——不放回常驻表。旧代际
    // 子进程的配置已过时，复用会让下一回合跑在旧配置上（设计 §6「旧代际泄漏」
    // 防线：换配置后在跑回合借走的子进程从这里收口）。走到这里的旧代际条目
    // 已无其他借者（多借分支在上面提前返回）
    if (runtime.generation !== this.generation) {
      logger.info('旧代际 runtime 归还即销毁', {
        agentId,
        generation: runtime.generation,
        currentGeneration: this.generation,
      });
      this.release(runtime);
      return;
    }
    if (this.residents.size >= RESIDENT_CAP) {
      this.release(runtime);
      logger.info('常驻上限已满，runtime 降级销毁', { agentId, cap: RESIDENT_CAP });
      return;
    }
    // 同 agentId 已有条目（换 runtime 覆盖归还场景）：条目仍被别的回合借用
    // （borrowCount > 0）时**不顶掉**——借用计数挂在条目上，顶掉即丢失：其借者
    // 归还时已不是当前条目，代际判定退化为「旧代际 → 销毁」，杀掉仍在跑的回合
    //（设计附录 A 已知限制第一条）。有借者的条目由最后一个借者归还时再处置；
    // 本次归还的进程不进入常驻，直接销毁（T6：销毁留痕——借者视角只看到进程
    // 没了，这里把原因写进日志便于对账）。
    const existing = this.residents.get(agentId);
    if (existing && existing.runtime !== runtime && existing.borrowCount > 0) {
      logger.info('覆盖归还销毁：常驻条目仍有借者', { agentId, pid: runtime.child.pid });
      this.release(runtime);
      return;
    }
    // 无借者的**异 runtime** 覆盖归还：旧条目整条销毁（修复波 M10，release 自带
    // 「清计时器 + 摘表 + kill」幂等三连）——改前「摘表不 kill」的动机只是换上
    // 新条目，但条目摘除后空闲计时器随之消失，旧子进程在 15 分钟空闲窗内再没有
    // 任何回收路径——孤儿进程。走到这里的异 runtime 旧条目必无借者（有借者的
    // 分支在上面提前返回），销毁是安全的；后续 acquire 复用新入表的 runtime，
    // 行为面不变。同一 runtime 的末次归还（计数 1→0）不是覆盖：只清旧计时器
    //（防悬挂到点误杀新条目，终审 T5a），条目在下方原样重武装，绝不销毁。
    if (existing && existing.runtime !== runtime) {
      this.release(existing.runtime);
    } else if (existing) {
      clearTimeout(existing.timer);
      this.residents.delete(agentId);
    }
    this.evict(agentId, runtime.child); // 防重复入池
    const timer = setTimeout(() => {
      this.residents.delete(agentId);
      this.release(runtime);
    }, this.residentIdleMs);
    timer.unref?.();
    // 规则 3 / D16：入表即无借者（计数 0），空闲计时器从这里武装
    this.residents.set(agentId, { runtime, timer, borrowCount: 0 });
  }

  /** 当前常驻 runtime 数。测试 + 监控用。 */
  residentCount(): number {
    return this.residents.size;
  }

  /** 指定 agent 常驻条目的当前借用计数（无条目 = 0）。测试 + 监控用。 */
  residentBorrowCount(agentId: string): number {
    return this.residents.get(agentId)?.borrowCount ?? 0;
  }

  /** 调整常驻空闲超时（测试注入用）。 */
  setResidentIdleMs(ms: number): void {
    this.residentIdleMs = ms;
  }

  /**
   * 从池中剔除指定子进程（C2 清理链：child 'exit' 时调用）。
   * 池中不存在该 child 时 no-op（可能已被 acquire 取走）。
   * 注意：本方法只清池条目，不 kill——调用方负责其余收尾。
   */
  evict(agentId: string, child: ChildProcess): void {
    // 常驻表连带清理：child 属于常驻条目时一并移除（防 kill 竞态残留）
    const resident = this.residents.get(agentId);
    if (resident && resident.runtime.child === child) {
      clearTimeout(resident.timer);
      this.residents.delete(agentId);
    }
    const pool = this.pools.get(agentId);
    if (!pool) return;
    const next = pool.filter((rt) => rt.child !== child);
    if (next.length !== pool.length) {
      this.pools.set(agentId, next);
    }
  }

  /** 当前池内 warm runtime 数（per agent）。测试 + 监控用。 */
  size(agentId: string): number {
    return this.pools.get(agentId)?.length ?? 0;
  }

  /**
   * 销毁所有 warm runtime——进程退出或单元测试 teardown 时调用。
   * 调用后所有池清空；本池进入终态（规则 5，设计 D6）：在途 warm / replenish /
   * acquire 晚到的子进程立即 kill 且不入池，acquire 抛「已销毁」。
   */
  destroyAll(): void {
    // 终态标记先行——kill 循环期间孵出的晚到 child 也能被 await 后的复核拦住
    this.disposed = true;
    for (const pool of this.pools.values()) {
      for (const rt of pool) {
        try {
          rt.child.kill();
        } catch {
          // 忽略——见 release()
        }
      }
    }
    this.pools.clear();
    // 常驻表连带清理：清计时器 + kill + 清表（进程退出 / 测试 teardown 全量回收）
    for (const resident of this.residents.values()) {
      clearTimeout(resident.timer);
      try {
        resident.runtime.child.kill();
      } catch {
        // 忽略——见 release()
      }
    }
    this.residents.clear();
  }

  /**
   * 换配置（2026-12-02 设计 §3.1 规则 5）：池内换芯，零等待、不杀在跑回合。
   * 步骤：
   *   1. 同步：generation += 1（第一行）——之后任何 acquire / warm 都不会再
   *      产出或外发旧代际子进程（代际在 spawn 开始时捕获，规则 1）
   *   2. 等在途的 warming（所有 agentId）——fill 落定后其条目才可达、可清；
   *      不等会出现「清完又被旧代际 fill 写回」的漏清（设计 §6 风险防线）
   *   3. 清掉**所有 agentId** 下旧代际且无人借的预热条目与常驻条目（kill）；
   *      在跑回合借走的常驻条目（borrowCount > 0）不动——最后一个借者归还时
   *      releaseResident 按代际销毁
   *   4. 对所有 agentId 后台补预热（不等待，D7）——调用方拿到「代际已换」即可，
   *      下一个回合若撞上空池就现孵
   * 幂等：连续两次 reconfigure 只是代际再 +1。
   */
  async reconfigure(): Promise<void> {
    // 第 1 步：同步抬代际——必须在任何异步步骤之前
    this.generation += 1;
    // 第 2 步：等在途 warming（allSettled：个别 fill 失败不阻塞换芯，失败原因
    // 已由 warm() 的调用方各自拿到）
    await Promise.allSettled([...this.warming.values()]);
    if (this.disposed) return; // 等待期间被 destroyAll——终态池止步，不再清理 / 补预热
    // 换芯时有活动条目的全部 agentId（含只有常驻 / 只有在途 warming 的）——
    // 第 4 步逐 agent 补回该 agent 的预热位（原常驻已在第 3 步销毁，进程数净
    // 持平）。键集不要收窄成只遍历 pools.keys()：本仓每池一个 agentId，
    // 「只有常驻」的 agentId 同样需要补回预热位
    const scopeIds = new Set<string>([
      ...this.pools.keys(),
      ...this.residents.keys(),
      ...this.warming.keys(),
    ]);
    // 第 3 步：清旧代际且未被借出的条目（warming 已全部落定，此时清不会被写回）
    for (const [agentId, pool] of this.pools) {
      const next: WarmRuntime[] = [];
      for (const rt of pool) {
        if (rt.generation === this.generation) {
          next.push(rt);
        } else {
          this.release(rt); // kill（release 对池条目只 kill，不动常驻表）
        }
      }
      if (next.length !== pool.length) this.pools.set(agentId, next);
    }
    for (const resident of this.residents.values()) {
      // 规则 2 / D16：只杀无人借的旧代际条目（borrowCount === 0）；在借条目
      // （计数 > 0）跳过不杀——最后一个借者归还时 releaseResident 按代际销毁
      //（release 自带「清计时器 + 移出常驻表 + kill」，此处条件即「可以杀」）
      if (resident.runtime.generation !== this.generation && resident.borrowCount === 0) {
        this.release(resident.runtime);
      }
    }
    // 第 4 步：后台补预热（不等待）
    for (const agentId of scopeIds) {
      void this.warm(agentId).catch((err: unknown) => {
        logger.warn('WarmPool reconfigure 后台补预热失败', { agentId, error: String(err) });
      });
    }
  }

  /**
   * 异步补充指定 agent 的池到 poolSize——不阻塞调用方。
   * 失败静默：spawn 失败的 runtime 不会入池，下次 acquire 时会再重试一次。
   */
  private replenishAsync(agentId: string): void {
    if (this.disposed) return; // 规则 5：终态池不补预热
    void this.warm(agentId).catch(() => {
      // spawn 失败——下次 acquire 时再尝试
    });
  }
}
