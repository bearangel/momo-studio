// electron/src/main/agent/tools/background-output.ts
//
// bash 后台命令的两种输出源，对上收敛成同一个读取接口（BgStream）：
//   - createMemoryTail：到点转后台的命令沿用管道——数据推进内存，维护
//     「未读新输出」（readNew 消费，超出 capChars 丢最旧的并留 note）与
//     「最近窗口」（detectWindow 查询，不受读进度影响，供写拦截检测用）
//   - createFileTail：显式后台的命令直接写日志文件——按「已读字节数」游标续读，
//     游标按实际消费的字节数推进（日志是 stdout 的原始字节：二进制输出、非 UTF-8
//     编码都可能出现，无效字节不允许反推游标）；文件比游标小（被主进程清零触发
//     滚动上限）时游标复位并留 note
//   - readFileHead：读日志文件头部（握手窗口内启动就退出时拼形态 A 用）
//
// 解码思路与 tools/shared/stream-decode.ts 一致：StringDecoder 缓存不完整的
// 尾字节，跨数据块拼接后再解码，避免把多字节字符解成 U+FFFD；截断一律按
// UTF-16 码元计（与前台 bash 的 10KB 截断同一口径），且不在代理对中间切断。
//
// 读取契约：hasUnread() / hasMore 只在「还有可交付的完整字符」时为 true——只剩
// 残缺尾字节（写入停在半个字符上）时都是 false。**空读取不等于没有未读输出**：
// 调用方不得拿 readNew 的空结果当「没有新输出」来循环，有没有新输出一律问
// hasUnread()。
//
// 本模块是零依赖叶子（只用 node:fs / node:string_decoder），后台命令表与
// 输出工具都会 import 它，不要引入仓库里的其他重模块。

import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';

/** readNew 的一次返回：新读到的文本、是否还有未读、给模型看的说明 */
export interface BgReadChunk { text: string; hasMore: boolean; note: string | null }

export interface BgStream {
  /** 取尚未读过的输出，最多 maxChars 个 UTF-16 码元。
   *  空读取不等于没有未读输出（可能是写入停在半个字符上）；调用方不得据此
   *  循环——有没有新输出一律问 hasUnread()。 */
  readNew(maxChars: number): BgReadChunk;
  /** 还有无可交付的完整字符；只剩残缺尾字节（写入停在半个字符上）时为 false */
  hasUnread(): boolean;
  /** 写拦截检测用：最近 windowChars 个字符 */
  detectWindow(windowChars: number): string;
}

// ---- 私有小函数 ----

const isHighSurrogate = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff;

/** 截取前 maxUnits 个码元；边界落在代理对中间时少取一个，保证字符完整 */
function takeFirstUnits(text: string, maxUnits: number): string {
  if (text.length <= maxUnits) return text;
  let cut = maxUnits;
  if (isHighSurrogate(text.charCodeAt(cut - 1)) && isLowSurrogate(text.charCodeAt(cut))) cut -= 1;
  return text.slice(0, cut);
}

/** 截取后 units 个码元；边界落在代理对中间时多含一个，保证字符完整 */
function takeLastUnits(text: string, units: number): string {
  if (text.length <= units) return text;
  let cut = text.length - units;
  if (cut > 0 && isLowSurrogate(text.charCodeAt(cut)) && isHighSurrogate(text.charCodeAt(cut - 1))) {
    cut -= 1;
  }
  return text.slice(cut);
}

/** 文件大小；读不到（不存在等）返回 null */
function fileSizeOf(filePath: string): number | null {
  try {
    return statSync(filePath).size;
  } catch {
    return null;
  }
}

/** 读文件 [start, start + length) 的字节段；文件读不出来（不存在等）返回 null */
function readByteRange(filePath: string, start: number, length: number): Buffer | null {
  if (length <= 0) return Buffer.alloc(0);
  let fd: number;
  try {
    fd = openSync(filePath, 'r');
  } catch {
    return null;
  }
  try {
    const buf = Buffer.alloc(length);
    const bytesRead = readSync(fd, buf, 0, length, start);
    return buf.subarray(0, bytesRead);
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

// buf[i] 处一个 UTF-8 单元的字节长度。整单元喂给 StringDecoder，喂入的字节与
// 消费的字节同步，输出码元与消费字节的对应才精确：
//   - ASCII 与无效字节（孤立续字节 / 非法首字节，如 0xff）→ 1
//   - 合法首字节收满续字节 → 2 / 3 / 4（值域非法的完整序列也整喂，U+FFFD 个数
//     由 StringDecoder 结算）
//   - 段尾收不满（残缺尾）→ 0：不算已消费，留在文件里等写入方补齐
//   - 续字节位置被非续字节打断 → 返回 1，从首字节起逐字节喂（它是流式状态机，
//     逐字节喂与整段喂的输出一致）
function utf8UnitLength(buf: Buffer, i: number): number {
  const b = buf[i]!;
  if (b < 0x80) return 1;
  let expect: number;
  if (b >= 0xc2 && b <= 0xdf) expect = 1;
  else if (b >= 0xe0 && b <= 0xef) expect = 2;
  else if (b >= 0xf0 && b <= 0xf4) expect = 3;
  else return 1;
  for (let k = 1; k <= expect; k += 1) {
    if (i + k >= buf.length) return 0;
    if ((buf[i + k]! & 0xc0) !== 0x80) return 1;
  }
  return expect + 1;
}

// 从字节段解出前 maxUnits 个码元，并给出对应的**实际消费字节数**。
// 游标推进必须用这个数，不能由文本反推：无效字节（解码为 U+FFFD）重编码比原字节
// 更宽（如 1 字节 0xff → 3 字节 U+FFFD），反推会让游标漂移——跳字或误触发滚动
// 上限复位。被 maxUnits 截掉的部分与段尾残缺字节都不算已消费（游标不推进，
// 下次再读）。
function decodePrefix(buf: Buffer, maxUnits: number): { text: string; consumed: number } {
  const decoder = new StringDecoder('utf8');
  let text = '';
  let consumed = 0;
  let i = 0;
  while (i < buf.length && text.length < maxUnits) {
    const unit = utf8UnitLength(buf, i);
    if (unit <= 0) break; // 段尾残缺：留给下次
    const part = decoder.write(buf.subarray(i, i + unit));
    if (text.length + part.length > maxUnits) break; // 放不下：末尾代理对跨界，整对留段里
    text += part;
    consumed += unit;
    i += unit;
  }
  return { text, consumed };
}

// 说明持有器：给模型看的说明（丢弃 / 复位等）。同类事件持续发生时只更新计数、
// 读取时生成一句，不逐次叠句（否则慢速长跑会让说明随溢出次数线性增长）；说明
// 跟着下一次带回内容的读取一起交付，交付一次就清，空读取不交付也不清。
function createNoteHolder(): {
  set(line: string): void;
  take(hasContent: boolean): string | null;
} {
  let note: string | null = null;
  return {
    set(line: string): void {
      note = line;
    },
    take(hasContent: boolean): string | null {
      if (!hasContent || note === null) return null;
      const out = note;
      note = null;
      return out;
    },
  };
}

// 游标之后是否还有「可交付的完整字符」（一个字符最多 2 个码元，用 maxUnits=2 探测）。
// 只剩残缺尾字节（写入停在半个字符上）→ false，等补齐后再读；这是 hasUnread /
// hasMore 的统一口径——调用方判「有没有新输出」只能用它，不能拿空读取判。
function hasDeliverableBytesAfter(filePath: string, cursor: number): boolean {
  const size = fileSizeOf(filePath);
  if (size === null) return false;
  const start = size < cursor ? 0 : cursor; // 被清零过：按从头重读口径
  const remaining = size - start;
  if (remaining <= 0) return false;
  if (remaining > 3) return true; // 残缺尾最多 3 字节，超出必有可交付内容
  const buf = readByteRange(filePath, start, remaining);
  if (buf === null) return false;
  return decodePrefix(buf, 2).consumed > 0;
}

/**
 * 到点转后台的命令用：管道数据推进来，内存里留「未读新输出」；超出 capChars 丢最旧的。
 * 最近窗口（detectWindow）同样按 capChars 封顶——查询窗口不超过 capChars 时完整可见。
 * 推进来的半个字符先被解码器持有（不算未读），补齐后才可读。
 * seedWindow：把转后台之前已随形态 B 交付过的那段文本补进检测窗口（shell-tools 的
 * toBackground 调用）——「累计输出（最近 64KB）」的口径与前台一致。
 */
export function createMemoryTail(capChars: number): BgStream & { push(chunk: Buffer): void; end(): void; seedWindow(text: string): void } {
  const decoder = new StringDecoder('utf8');
  let unread = ''; // 尚未被 readNew 取走的新输出
  let recentWindow = ''; // 累计输出的最近窗口（与读进度无关，readNew 不动它）
  let droppedBytes = 0; // 累计丢弃的字节数（丢弃的是文本，按 UTF-8 编码数）
  const notes = createNoteHolder();

  // 追加一段已解码文本；未读超出上限丢最旧的，丢弃只累计字节数（读取时生成一句）
  const append = (decoded: string): void => {
    if (decoded.length === 0) return;
    recentWindow += decoded;
    if (recentWindow.length > capChars) recentWindow = recentWindow.slice(recentWindow.length - capChars);
    unread += decoded;
    if (unread.length > capChars) {
      const dropped = unread.slice(0, unread.length - capChars);
      unread = unread.slice(dropped.length);
      droppedBytes += Buffer.byteLength(dropped, 'utf8');
      notes.set(`（更早的约 ${droppedBytes} 字节输出已丢弃）`);
    }
  };

  return {
    push(chunk: Buffer): void {
      append(decoder.write(chunk));
    },
    end(): void {
      // 冲出不完整尾字节（解成 U+FFFD 收尾），不抛
      append(decoder.end());
    },
    // 种进检测窗口（不进未读区）：readNew 读不到它（不产生任何未读输出），
    // hasUnread() 不因此变 true，也不占用「未读新输出」的丢弃上限——
    // 只让 detectWindow 查得到，供结束时的写拦截检测与运行中提示使用。
    seedWindow(text: string): void {
      if (text.length === 0) return;
      recentWindow += text;
      if (recentWindow.length > capChars) recentWindow = recentWindow.slice(recentWindow.length - capChars);
    },
    readNew(maxChars: number): BgReadChunk {
      const text = takeFirstUnits(unread, maxChars);
      unread = unread.slice(text.length);
      return { text, hasMore: unread.length > 0, note: notes.take(text.length > 0) };
    },
    hasUnread(): boolean {
      // 半个字符还在解码器手里时 unread 不变——符合「只有可交付的完整字符才算未读」
      return unread.length > 0;
    },
    detectWindow(windowChars: number): string {
      return takeLastUnits(recentWindow, windowChars);
    },
  };
}

/**
 * 显式后台的命令用：按「已读字节数」游标读日志文件。
 * 文件不需要事先存在（创建时不读它）；文件比游标小（被主进程清零触发滚动上限）
 * 时游标复位并留说明。每次读取用独立的 StringDecoder：段尾不完整的字节留在文件里
 * （游标不推进），等写入方补齐后下次再解，不会把半个字符交付出去。
 */
export function createFileTail(filePath: string): BgStream {
  let cursor = 0; // 已读字节数
  const notes = createNoteHolder();

  const readNew = (maxChars: number): BgReadChunk => {
    const size = fileSizeOf(filePath);
    if (size === null) return { text: '', hasMore: false, note: null };
    if (size < cursor) {
      // 文件被清零重写过（滚动上限）：游标复位，从头重新读
      cursor = 0;
      notes.set('（更早的输出超过滚动上限，已被清除）');
    }
    const remaining = size - cursor;
    if (remaining <= 0) return { text: '', hasMore: false, note: null };
    // 码元上限换算字节上限按最宽的 UTF-8 编码（4 字节）取，读多不读少
    const buf = readByteRange(filePath, cursor, Math.min(remaining, maxChars * 4));
    if (buf === null || buf.length === 0) return { text: '', hasMore: false, note: null };
    const { text, consumed } = decodePrefix(buf, maxChars);
    cursor += consumed;
    return { text, hasMore: hasDeliverableBytesAfter(filePath, cursor), note: notes.take(text.length > 0) };
  };

  return {
    readNew,
    hasUnread(): boolean {
      return hasDeliverableBytesAfter(filePath, cursor);
    },
    detectWindow(windowChars: number): string {
      const size = fileSizeOf(filePath);
      if (size === null || windowChars <= 0) return '';
      // 从末尾取 windowChars 个码元所需字节（最宽 4 字节/码元）外加前沿余量：
      // 段首若切在字符中间，解码出的替换符会被 takeLastUnits 裁掉
      const byteLen = Math.min(size, windowChars * 4 + 16);
      const buf = readByteRange(filePath, size - byteLen, byteLen);
      if (buf === null) return '';
      // 不调 decoder.end()：文件末尾若恰好停在半个字符上，不交付替换符
      return takeLastUnits(new StringDecoder('utf8').write(buf), windowChars);
    },
  };
}

/** 读文件头部（握手窗口内启动就退出时拼形态 A 用），多字节字符不在中间截断 */
export function readFileHead(filePath: string, maxChars: number): { text: string; truncated: boolean } {
  const size = fileSizeOf(filePath);
  if (size === null || size === 0) return { text: '', truncated: false };
  const buf = readByteRange(filePath, 0, Math.min(size, maxChars * 4));
  if (buf === null) return { text: '', truncated: false };
  const text = takeFirstUnits(new StringDecoder('utf8').write(buf), maxChars);
  // 交付文本之外文件里还有字节（含恰好停在半个字符上的情况）即视为被截断
  return { text, truncated: size > Buffer.byteLength(text, 'utf8') };
}
