// electron/src/main/agent/tools/background-output.ts
//
// bash 后台命令的两种输出源，对上收敛成同一个读取接口（BgStream）：
//   - createMemoryTail：到点转后台的命令沿用管道——数据推进内存，维护
//     「未读新输出」（readNew 消费，超出 capChars 丢最旧的并留 note）与
//     「最近窗口」（detectWindow 查询，不受读进度影响，供写拦截检测用）
//   - createFileTail：显式后台的命令直接写日志文件——按「已读字节数」游标续读，
//     文件比游标小（被主进程清零触发滚动上限）时游标复位并留 note
//   - readFileHead：读日志文件头部（握手窗口内启动就退出时拼形态 A 用）
//
// 解码思路与 tools/shared/stream-decode.ts 一致：StringDecoder 缓存不完整的
// 尾字节，跨数据块拼接后再解码，避免把多字节字符解成 U+FFFD；截断一律按
// UTF-16 码元计（与前台 bash 的 10KB 截断同一口径），且不在代理对中间切断。
//
// 本模块是零依赖叶子（只用 node:fs / node:string_decoder），后台命令表与
// 输出工具都会 import 它，不要引入仓库里的其他重模块。

import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';

/** readNew 的一次返回：新读到的文本、是否还有未读、给模型看的说明 */
export interface BgReadChunk { text: string; hasMore: boolean; note: string | null }

export interface BgStream {
  /** 取尚未读过的输出，最多 maxChars 个 UTF-16 码元 */
  readNew(maxChars: number): BgReadChunk;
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

/**
 * 到点转后台的命令用：管道数据推进来，内存里留「未读新输出」；超出 capChars 丢最旧的。
 * 最近窗口（detectWindow）同样按 capChars 封顶——查询窗口不超过 capChars 时完整可见。
 */
export function createMemoryTail(capChars: number): BgStream & { push(chunk: Buffer): void; end(): void } {
  const decoder = new StringDecoder('utf8');
  let unread = ''; // 尚未被 readNew 取走的新输出
  let recentWindow = ''; // 累计输出的最近窗口（与读进度无关，readNew 不动它）
  let pendingNote: string | null = null;

  // 追加一段已解码文本；未读超出上限丢最旧的并记说明
  // （说明跟着下一次带回内容的读取一起交付，交付一次就清掉）
  const append = (decoded: string): void => {
    if (decoded.length === 0) return;
    recentWindow += decoded;
    if (recentWindow.length > capChars) recentWindow = recentWindow.slice(recentWindow.length - capChars);
    unread += decoded;
    if (unread.length > capChars) {
      const dropped = unread.length - capChars;
      unread = unread.slice(dropped);
      const line = `输出超出内存保留上限（${capChars} 个字符），已丢弃最早的 ${dropped} 个字符`;
      pendingNote = pendingNote === null ? line : `${pendingNote}；${line}`;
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
    readNew(maxChars: number): BgReadChunk {
      const text = takeFirstUnits(unread, maxChars);
      unread = unread.slice(text.length);
      let note: string | null = null;
      if (text.length > 0 && pendingNote !== null) {
        note = pendingNote;
        pendingNote = null;
      }
      return { text, hasMore: unread.length > 0, note };
    },
    hasUnread(): boolean {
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
 * 时游标复位并留说明。每次读取用独立的 StringDecoder：本段末尾不完整的字节
 * 留在文件里（游标不前进），下次从头再解，不会把半个字符交付出去。
 */
export function createFileTail(filePath: string): BgStream {
  let cursor = 0; // 已读字节数
  let pendingNote: string | null = null;

  const readNew = (maxChars: number): BgReadChunk => {
    const size = fileSizeOf(filePath);
    if (size === null) return { text: '', hasMore: false, note: null };
    if (size < cursor) {
      // 文件被清零重写过（滚动上限）：游标复位，从头重新读
      cursor = 0;
      const line = '日志文件比已读游标小，应已被清空重写（触发滚动上限），已从头重新读取';
      pendingNote = pendingNote === null ? line : `${pendingNote}；${line}`;
    }
    const remaining = size - cursor;
    if (remaining <= 0) return { text: '', hasMore: false, note: null };
    // 码元上限换算字节上限按最宽的 UTF-8 编码（4 字节）取，读多不读少
    const buf = readByteRange(filePath, cursor, Math.min(remaining, maxChars * 4));
    if (buf === null || buf.length === 0) return { text: '', hasMore: false, note: null };
    // 不调 decoder.end()：本段末尾的不完整字节属于还没写完的半个字符，
    // 留在文件里（游标未推进），等后续数据补齐后下次再解
    const text = takeFirstUnits(new StringDecoder('utf8').write(buf), maxChars);
    cursor += Buffer.byteLength(text, 'utf8');
    let note: string | null = null;
    if (text.length > 0 && pendingNote !== null) {
      note = pendingNote;
      pendingNote = null;
    }
    return { text, hasMore: size > cursor, note };
  };

  return {
    readNew,
    hasUnread(): boolean {
      const size = fileSizeOf(filePath);
      if (size === null) return false;
      // 文件比游标小（被清零过）时按「从头重读」口径：有内容即有未读
      return size > (size < cursor ? 0 : cursor);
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
