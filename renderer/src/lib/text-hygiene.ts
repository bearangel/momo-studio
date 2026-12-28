// renderer/src/lib/text-hygiene.ts
//
// electron/src/main/storage/messages/text-hygiene.ts 的镜像实现（F3）。
// 主进程无法 import renderer 源码（electron tsconfig rootDir 封死），故镜像 +
// 双侧单测锁语义——改任意一侧必须同步另一侧（momo-boundary-rules 镜像纪律，
// 同 stream-aggregator ↔ export-aggregator 先例）。
// 注：`HiddenContextStripper` 为渲染层独有（增量状态机）；`stripHiddenContext` 仍与 electron 侧镜像一致。

/** 完整 secrecy 块（非贪婪，跨行） */
const SECRECY_BLOCK_RE = /<secrecy>[\s\S]*?<\/secrecy>/g;
/** 未闭合尾段（流式中途——开标签之后全部隐藏，闭标签到达即转为完整块规则） */
const SECRECY_UNCLOSED_RE = /<secrecy>[\s\S]*$/;

/**
 * 剥离正文中的 <secrecy> 隐藏上下文块（完整块 + 未闭合尾段）。
 * 不含标签的文本原样返回（快速路径，避免对每条增量聚合跑正则）。
 */
export function stripHiddenContext(text: string): string {
  if (!text.includes('<secrecy>')) return text;
  return text.replace(SECRECY_BLOCK_RE, '').replace(SECRECY_UNCLOSED_RE, '');
}

/** `<secrecy>` 开标签长度 9：外部态待定后缀最多留 8 个字符（标签长度 − 1）。 */
const OPEN = '<secrecy>';
/** `</secrecy>` 闭标签长度 10：内部态尾串最多留 9 个字符（标签长度 − 1）。 */
const CLOSE = '</secrecy>';
const OPEN_KEEP = OPEN.length - 1;
const CLOSE_KEEP = CLOSE.length - 1;

/**
 * `<secrecy>` 剥离的流式状态机：`append(delta)` 按增量推进，`value()` 返回与
 * `stripHiddenContext(全文)` 逐字符等价的结果（每次 append 后任意前缀都成立）。
 *
 * - 外部态：只保留可能是 `<secrecy>` 前缀的尾部短串 `pending`（≤ 8 字符），
 *   其余可见文本立刻进入 `out`。
 * - 内部态：只保留可能是 `</secrecy>` 前缀的尾串 `carry`（≤ 9 字符），
 *   等到完整闭标签再转回外部态；内部内容不输出。
 */
export class HiddenContextStripper {
  /** 已确认的可见输出 */
  private out = '';
  /** 外部态待定后缀（未完成的 `<secrecy>` 开标签前缀；未补全前按可见文本输出） */
  private pending = '';
  /** 是否处于 `<secrecy>` 内部（隐藏上下文） */
  private inside = false;
  /** 内部态尾串（用于跨增量边界识别被切开的 `</secrecy>`） */
  private carry = '';
  /** value() 缓存；append 有非空输入即失效 */
  private cached: string | null = null;

  constructor(text = '') {
    if (text.length > 0) this.append(text);
  }

  append(delta: string): void {
    if (delta.length === 0) return;
    this.cached = null;
    let rest = delta;
    if (this.inside) {
      const buf = this.carry + rest;
      const closeAt = buf.indexOf(CLOSE);
      if (closeAt === -1) {
        this.carry = buf.length > CLOSE_KEEP ? buf.slice(-CLOSE_KEEP) : buf;
        return;
      }
      this.inside = false;
      this.carry = '';
      rest = buf.slice(closeAt + CLOSE.length);
    }
    this.feedOutside(rest);
  }

  /** 外部态处理：循环剥离完整块与进入未闭合尾段；末尾保留 `<secrecy>` 的可能前缀。 */
  private feedOutside(input: string): void {
    let buf = this.pending + input;
    this.pending = '';
    for (;;) {
      const openAt = buf.indexOf(OPEN);
      if (openAt === -1) break;
      this.out += buf.slice(0, openAt);
      const rest = buf.slice(openAt + OPEN.length);
      const closeAt = rest.indexOf(CLOSE);
      if (closeAt === -1) {
        this.inside = true;
        this.carry = rest.length > CLOSE_KEEP ? rest.slice(-CLOSE_KEEP) : rest;
        return;
      }
      buf = rest.slice(closeAt + CLOSE.length);
    }
    // 取 buf 的最长真后缀（≤ 8 字符）使其是 OPEN 的前缀，留待下一批补齐
    let keep = 0;
    const max = Math.min(OPEN_KEEP, buf.length);
    for (let k = max; k >= 1; k--) {
      if (OPEN.startsWith(buf.slice(buf.length - k))) {
        keep = k;
        break;
      }
    }
    this.out += buf.slice(0, buf.length - keep);
    this.pending = keep === 0 ? '' : buf.slice(buf.length - keep);
  }

  value(): string {
    if (this.cached === null) {
      // 外部态的 pending 只是未完成的标签前缀，未完整开标签不剥离、属可见文本；
      // 内部态的 carry 是隐藏内容，不输出。
      this.cached = this.inside ? this.out : this.out + this.pending;
    }
    return this.cached;
  }
}
