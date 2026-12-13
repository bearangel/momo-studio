// renderer/src/lib/fuzzy-match.ts
//
// 共享模糊与跳词匹配引擎（零外部依赖纯 TS 叶子模块，spec §4.1 & 附录 A R4）。
//
// 本文件是 electron/src/main/search/fuzzy-match.ts 的整文件复制镜像——renderer 与
// electron 为两个独立 workspace（ESM vs CJS），跨 workspace 复用采用整文件镜像 +
// 同步锁模式：改动任何一份，同一 commit 必须同步更新另一份；导出一致、逐字一致与
// 行为一致由 electron/tests/search/fuzzy-match-sync.test.ts 双锁强制守卫。

/** 字段匹配模式：短标识用跳字模糊，长正文用连续子串（防跳字噪音误报） */
export type MatchMode = 'fuzzy' | 'substring';

/** 多字段记录检索的单个字段描述 */
export interface SearchField {
  text: string;
  weight: number;
  mode: MatchMode;
}

/** 路径索引候选条目（lowerPath 须经 normalizeSearchPath 预归一，baseStart 为末个 `/` 后下标或 0） */
export interface PathCandidate {
  path: string;
  lowerPath: string;
  baseStart: number;
  depth: number;
  isDirectory: boolean;
}

/** 统一过滤返回结构：始终全量打分再截取，totalMatched 精确反映命中总数 */
export interface FuzzyFilterResult<T> {
  items: T[];
  totalMatched: number;
}

/** 自然序比较器（缓存单实例，避免在排序热路径反复构造 options） */
const NATURAL_COLLATOR = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: 'base',
});

/** 路径打分常量：basename 命中显著高于纯路径命中，全词命中 basename 追加聚焦加分 */
const BASENAME_WEIGHT = 2;
const ALL_BASENAME_BONUS = 1000;

/** 词边界连续子串探查上限，避免极端重复字符文本退化 */
const MAX_BOUNDARY_PROBES = 16;

/** 判定码点是否属于 ECMAScript `\\s` 空白全集（ASCII 空白、行终止符、BOM 与 Unicode Zs） */
function isWhitespaceCode(code: number): boolean {
  if (code <= 0x20) {
    return code === 0x20 || (code >= 0x09 && code <= 0x0d);
  }
  if (code < 0x00a0) return false;
  return (
    code === 0x00a0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  );
}

function isSeparatorCode(code: number): boolean {
  return (
    code === 0x2f || // /
    code === 0x5c || // \
    code === 0x2d || // -
    code === 0x5f || // _
    code === 0x2e || // .
    code === 0x20 || // 空格
    code === 0x09 || // \t
    code === 0x28 || // (
    code === 0x29 || // )
    code === 0x5b || // [
    code === 0x5d || // ]
    code === 0x3a || // :
    code === 0x2c // ,
  );
}

function isAsciiUpper(code: number): boolean {
  return code >= 0x41 && code <= 0x5a;
}

function isAsciiLower(code: number): boolean {
  return code >= 0x61 && code <= 0x7a;
}

function isAsciiDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

/** 逐字符扫描归一化内核（无正则，常态无特殊字符时零额外字符串拼接） */
function normalizeCore(raw: string, slashBackslash: boolean): string {
  if (raw.length === 0) return '';
  const lower = raw.toLowerCase();
  const len = lower.length;
  let out = '';
  let lastCopied = 0;

  for (let i = 0; i < len; i++) {
    const code = lower.charCodeAt(i);
    let mapped = -1;
    if (code >= 0xff01 && code <= 0xff5e) {
      mapped = code - 0xfee0;
      if (mapped >= 0x41 && mapped <= 0x5a) {
        mapped += 32;
      }
      if (slashBackslash && mapped === 0x5c) {
        mapped = 0x2f;
      }
    } else if (code === 0x3000) {
      mapped = 0x20;
    } else if (code === 0x3001) {
      mapped = 0x2c;
    } else if (code === 0x2014 || code === 0x2013) {
      mapped = 0x2d;
    } else if (slashBackslash && code === 0x5c) {
      mapped = 0x2f;
    }

    if (mapped !== -1) {
      if (i > lastCopied) {
        out += lower.slice(lastCopied, i);
      }
      out += String.fromCharCode(mapped);
      lastCopied = i + 1;
    }
  }

  if (lastCopied === 0) return lower;
  if (lastCopied < len) out += lower.slice(lastCopied);
  return out;
}

/**
 * 文本归一化：大小写转小写、全角 ASCII 转半角、全角空格 `　` 转半角空格、
 * 中文顿号/破折号归一为半角等价符号。
 */
export function normalizeSearchText(raw: string): string {
  return normalizeCore(raw, false);
}

/**
 * 路径归一化：在文本归一化基础上将半角/全角反斜杠统一为正斜杠 `/`。
 */
export function normalizeSearchPath(raw: string): string {
  return normalizeCore(raw, true);
}

/** 无正则去除首尾空白（兼容 ASCII 空白、NBSP 与全角空格） */
function trimWhitespace(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && isWhitespaceCode(text.charCodeAt(start))) start++;
  while (end > start && isWhitespaceCode(text.charCodeAt(end - 1))) end--;
  return start === 0 && end === text.length ? text : text.slice(start, end);
}

/** 去除首尾正斜杠，供目录范围前缀规整使用 */
function trimSlashes(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && text.charCodeAt(start) === 0x2f) start++;
  while (end > start && text.charCodeAt(end - 1) === 0x2f) end--;
  return start === 0 && end === text.length ? text : text.slice(start, end);
}

/** 将归一化后的查询按空白（含全角空格）切分为非空词元数组 */
export function tokenizeQuery(normalizedQuery: string): string[] {
  const tokens: string[] = [];
  const len = normalizedQuery.length;
  let start = -1;
  for (let i = 0; i < len; i++) {
    if (isWhitespaceCode(normalizedQuery.charCodeAt(i))) {
      if (start !== -1) {
        tokens.push(normalizedQuery.slice(start, i));
        start = -1;
      }
    } else if (start === -1) {
      start = i;
    }
  }
  if (start !== -1) {
    tokens.push(normalizedQuery.slice(start));
  }
  return tokens;
}

/** 将词元预拆为单字符数组，供热路径借助引擎内置 SIMD indexOf 加速前向子序列剪枝 */
function splitTokenChars(token: string): string[] {
  const len = token.length;
  const chars = new Array<string>(len);
  for (let i = 0; i < len; i++) {
    chars[i] = token.charAt(i);
  }
  return chars;
}

/** 判定下标 pos 在区间 [rangeStart, rangeEnd) 内是否位于词边界或驼峰大写跳变处 */
function isWordBoundary(
  normText: string,
  pos: number,
  alignedOrig: string | undefined,
  rangeStart: number,
  rangeEnd: number,
): boolean {
  if (pos <= rangeStart) return true;
  if (isSeparatorCode(normText.charCodeAt(pos - 1))) return true;
  if (alignedOrig !== undefined) {
    const cur = alignedOrig.charCodeAt(pos);
    if (isAsciiUpper(cur)) {
      const prev = alignedOrig.charCodeAt(pos - 1);
      if (isAsciiLower(prev) || isAsciiDigit(prev)) return true;
      if (
        isAsciiUpper(prev) &&
        pos + 1 < rangeEnd &&
        isAsciiLower(alignedOrig.charCodeAt(pos + 1))
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * 对区间 [rangeStart, rangeEnd) 内已命中的连续子串打分：
 * - 精确匹配：1000
 * - 前缀匹配：(800, 880)
 * - 词边界连续子串：(550, 670)
 * - 普通连续子串：(350, 470)
 */
function scoreContiguousHit(
  token: string,
  normText: string,
  firstPos: number,
  rangeStart: number,
  rangeEnd: number,
  alignedOrig: string | undefined,
): number {
  const tLen = token.length;
  const nLen = rangeEnd - rangeStart;

  if (firstPos === rangeStart) {
    if (nLen === tLen) return 1000;
    return 800 + (80 * tLen) / nLen;
  }

  let boundaryPos = -1;
  if (isWordBoundary(normText, firstPos, alignedOrig, rangeStart, rangeEnd)) {
    boundaryPos = firstPos;
  } else {
    let probe = firstPos + 1;
    let hops = 0;
    while (hops < MAX_BOUNDARY_PROBES && probe + tLen <= rangeEnd) {
      const nextPos = normText.indexOf(token, probe);
      if (nextPos === -1 || nextPos + tLen > rangeEnd) break;
      if (isWordBoundary(normText, nextPos, alignedOrig, rangeStart, rangeEnd)) {
        boundaryPos = nextPos;
        break;
      }
      probe = nextPos + 1;
      hops++;
    }
  }

  const extraLen = nLen - tLen;
  if (boundaryPos !== -1) {
    const relPos = boundaryPos - rangeStart;
    const endPos = boundaryPos + tLen;
    const endBonus =
      endPos >= rangeEnd ||
      isSeparatorCode(normText.charCodeAt(endPos)) ||
      isWordBoundary(normText, endPos, alignedOrig, rangeStart, rangeEnd)
        ? 20
        : 0;
    return (
      650 -
      (70 * relPos) / (relPos + 20) -
      (30 * extraLen) / (extraLen + 40) +
      endBonus
    );
  }

  const relPos = firstPos - rangeStart;
  return 470 - (80 * relPos) / (relPos + 20) - (40 * extraLen) / (extraLen + 40);
}

/**
 * 在 normText 的子区间 [rangeStart, rangeEnd) 上执行零切片单遍打分。
 * fuzzy 模式下先用原生 indexOf 逐字符做前向子序列剪枝（不命中零分配），命中后先查
 * 连续子串档位，未中再从末命中点反向收紧跨度并按紧密度、连续片段与词边界打分，
 * 值域严格落在 [10, 320]。
 */
function scoreTokenMatchRange(
  token: string,
  normText: string,
  rangeStart: number,
  rangeEnd: number,
  mode: MatchMode,
  alignedOrig: string | undefined,
  tokenChars?: readonly string[],
): number | null {
  const tLen = token.length;
  if (tLen === 0) return 0;
  const nLen = rangeEnd - rangeStart;
  if (tLen > nLen) return null;

  // substring 模式与单字符词元仅可能连续命中，直接走 indexOf 热路径
  if (mode === 'substring' || tLen === 1) {
    const pos = normText.indexOf(token, rangeStart);
    if (pos === -1 || pos + tLen > rangeEnd) return null;
    return scoreContiguousHit(token, normText, pos, rangeStart, rangeEnd, alignedOrig);
  }

  // fuzzy 模式（tLen >= 2）：借助 V8 原生 SIMD indexOf 做前向子序列剪枝，不匹配零分配
  const firstChar = tokenChars !== undefined ? tokenChars[0]! : token.charAt(0);
  const firstMatch = normText.indexOf(firstChar, rangeStart);
  if (firstMatch === -1 || firstMatch > rangeEnd - tLen) return null;

  let pos = firstMatch;
  if (tokenChars !== undefined) {
    for (let ti = 1; ti < tLen; ti++) {
      pos = normText.indexOf(tokenChars[ti]!, pos + 1);
      if (pos === -1 || pos > rangeEnd - (tLen - ti)) return null;
    }
  } else {
    for (let ti = 1; ti < tLen; ti++) {
      pos = normText.indexOf(token.charAt(ti), pos + 1);
      if (pos === -1 || pos > rangeEnd - (tLen - ti)) return null;
    }
  }
  const lastMatch = pos;

  // 前向扫描已证明存在连续前缀匹配时，免去一次整串 indexOf
  if (firstMatch === rangeStart && lastMatch - firstMatch + 1 === tLen) {
    if (nLen === tLen) return 1000;
    return 800 + (80 * tLen) / nLen;
  }

  // 任何连续子串必然从 >= firstMatch 开始（firstMatch 是 token[0] 的首次出现）
  const subPos = normText.indexOf(token, firstMatch);
  if (subPos !== -1 && subPos + tLen <= rangeEnd) {
    return scoreContiguousHit(token, normText, subPos, rangeStart, rangeEnd, alignedOrig);
  }

  // 反向收紧跨度（fzf 双遍技巧）：从 lastMatch 回溯找到最紧密窗口，零数组分配
  let bti = tLen - 1;
  let btc = token.charCodeAt(bti);
  let prevNi = -1;
  let tightFirst = firstMatch;
  let contiguousCount = 0;
  let boundaryCount = 0;

  for (let ni = lastMatch; ni >= firstMatch; ni--) {
    if (normText.charCodeAt(ni) === btc) {
      if (isWordBoundary(normText, ni, alignedOrig, rangeStart, rangeEnd)) {
        boundaryCount++;
      }
      if (prevNi !== -1 && prevNi - ni === 1) {
        contiguousCount++;
      }
      prevNi = ni;
      if (bti === 0) {
        tightFirst = ni;
        break;
      }
      bti--;
      btc = token.charCodeAt(bti);
    }
  }

  const span = lastMatch - tightFirst + 1;
  const density = tLen / span;
  const contiguousRatio = contiguousCount / (tLen - 1);
  const boundaryRatio = boundaryCount / tLen;
  const relFirst = tightFirst - rangeStart;
  const startBonus = relFirst === 0 ? 25 : Math.max(0, 15 - relFirst * 0.3);
  const lengthPenalty = (25 * (nLen - tLen)) / (nLen - tLen + 40);

  const raw =
    40 +
    density * 140 +
    contiguousRatio * 60 +
    boundaryRatio * 55 +
    startBonus -
    lengthPenalty;
  return raw < 10 ? 10 : raw > 320 ? 320 : raw;
}

/**
 * 单词元匹配打分（对 token 与 normText 做幂等归一，origText 可选用于驼峰词边界加分）。
 * 返回正分数表示命中（越高越相关），`null` 表示未命中。
 */
export function scoreTokenMatch(
  token: string,
  normText: string,
  mode: MatchMode,
  origText?: string,
): number | null {
  const normToken = normalizeSearchText(token);
  const normTarget = normalizeSearchText(normText);
  const alignedOrig =
    origText !== undefined && origText.length === normTarget.length ? origText : undefined;
  return scoreTokenMatchRange(normToken, normTarget, 0, normTarget.length, mode, alignedOrig);
}

/** 对已切分词元执行多字段记录打分（所有词元 AND，跨字段取各自最高加权分之和） */
function scoreRecordTokens(
  tokens: readonly string[],
  tokenCharsList: readonly (readonly string[])[],
  fields: readonly SearchField[],
): number | null {
  const fLen = fields.length;
  if (fLen === 0) return null;

  const tCount = tokens.length;
  let total = 0;
  // 仅在多词查询时按需缓存字段归一化文本，避免单词查询产生数组分配
  let normCache: string[] | null = null;

  for (let ti = 0; ti < tCount; ti++) {
    const tok = tokens[ti]!;
    const chars = tokenCharsList[ti];
    let matched = false;
    let best = -Infinity;

    for (let fi = 0; fi < fLen; fi++) {
      const field = fields[fi]!;
      if (field.text.length === 0) continue;

      let norm: string;
      if (ti === 0) {
        norm = normalizeSearchText(field.text);
        if (tCount > 1) {
          if (normCache === null) normCache = new Array<string>(fLen);
          normCache[fi] = norm;
        }
      } else {
        norm = normCache![fi] ?? '';
      }

      const alignedOrig = field.text.length === norm.length ? field.text : undefined;
      const s = scoreTokenMatchRange(tok, norm, 0, norm.length, field.mode, alignedOrig, chars);
      if (s !== null) {
        const weighted = s * field.weight;
        if (!matched || weighted > best) {
          matched = true;
          best = weighted;
        }
      }
    }

    if (!matched) return null;
    total += best;
  }

  return total;
}

/**
 * 多字段记录打分：空/纯空白查询返回 `0`（全部命中）；
 * 非空查询要求每个词元至少命中一个字段，返回各词元最佳加权分之和。
 */
export function scoreRecordMatch(query: string, fields: readonly SearchField[]): number | null {
  const tokens = tokenizeQuery(normalizeSearchText(query));
  if (tokens.length === 0) return 0;
  const charsList = tokens.map(splitTokenChars);
  return scoreRecordTokens(tokens, charsList, fields);
}

/** 路径查询解析结果（scorePathMatch 与 fuzzyFilterPaths 共用，杜绝双口径漂移） */
type ParsedPathQuery =
  | { kind: 'invalid' }
  | { kind: 'empty'; prefixWithSlash: string }
  | {
      kind: 'tokens';
      prefixWithSlash: string;
      tokens: string[];
      tokenChars: string[][];
      tokenHasSlash: boolean[];
    };

/**
 * 按评审裁定 R4 与 Review Focus #1 解析路径查询：
 * 1. 若显式传入非空 `dirPrefix`：只保留 `lowerPath.startsWith(normPrefix + '/')` 后代，
 *    并对相对该目录的剩余路径应用 `query`；
 * 2. 若未传 `dirPrefix` 但去首尾空白后的归一化查询以 `/` 结尾：在空格拆分前按整段前缀
 *    做目录范围硬限定（兼容含空格中文目录如 `需求文档/ERP 二期/`）；孤立 `/` 返回 invalid；
 * 3. 其余查询（含自由输入 `docs/order` / `be/ord`）全量参与多词与跳字路径打分。
 */
function parsePathQuery(query: string, dirPrefix?: string): ParsedPathQuery {
  const normQuery = normalizeSearchPath(query);
  const trimmedQuery = trimWhitespace(normQuery);

  let basePrefix = '';
  if (dirPrefix !== undefined) {
    const trimmedDir = trimWhitespace(normalizeSearchPath(dirPrefix));
    if (trimmedDir.length > 0) {
      const cleanDir = trimSlashes(trimmedDir);
      if (cleanDir.length === 0) return { kind: 'invalid' };
      basePrefix = cleanDir;
    }
  }

  if (trimmedQuery.length === 0) {
    return {
      kind: 'empty',
      prefixWithSlash: basePrefix.length > 0 ? `${basePrefix}/` : '',
    };
  }

  if (trimmedQuery.charCodeAt(trimmedQuery.length - 1) === 0x2f) {
    const cleanSub = trimSlashes(trimmedQuery);
    if (cleanSub.length === 0) return { kind: 'invalid' };
    const combined = basePrefix.length > 0 ? `${basePrefix}/${cleanSub}` : cleanSub;
    return { kind: 'empty', prefixWithSlash: `${combined}/` };
  }

  const tokens = tokenizeQuery(trimmedQuery);
  if (tokens.length === 0) {
    return {
      kind: 'empty',
      prefixWithSlash: basePrefix.length > 0 ? `${basePrefix}/` : '',
    };
  }

  const tokenHasSlash = new Array<boolean>(tokens.length);
  const tokenChars = new Array<string[]>(tokens.length);
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    tokenHasSlash[i] = tok.indexOf('/') !== -1;
    tokenChars[i] = splitTokenChars(tok);
  }

  return {
    kind: 'tokens',
    prefixWithSlash: basePrefix.length > 0 ? `${basePrefix}/` : '',
    tokens,
    tokenChars,
    tokenHasSlash,
  };
}

/** 用已解析的路径查询对单条 PathCandidate 打分（零字符串切片分配） */
function scoreParsedPath(parsed: ParsedPathQuery, candidate: PathCandidate): number | null {
  if (parsed.kind === 'invalid') return null;

  const lowerPath = candidate.lowerPath;
  const end = lowerPath.length;
  const prefix = parsed.prefixWithSlash;
  let rangeStart = 0;

  if (prefix.length > 0) {
    if (end <= prefix.length || !lowerPath.startsWith(prefix)) return null;
    rangeStart = prefix.length;
  }

  if (parsed.kind === 'empty') return 0;

  const alignedOrig = candidate.path.length === end ? candidate.path : undefined;
  const safeBaseStart =
    candidate.baseStart < rangeStart
      ? rangeStart
      : candidate.baseStart > end
        ? end
        : candidate.baseStart;

  const tokens = parsed.tokens;
  const tokenChars = parsed.tokenChars;
  const tokenHasSlash = parsed.tokenHasSlash;
  const tCount = tokens.length;
  let totalScore = 0;
  let allInBasename = true;

  for (let i = 0; i < tCount; i++) {
    const tok = tokens[i]!;
    const chars = tokenChars[i]!;
    const hasSlash = tokenHasSlash[i]!;

    if (!hasSlash && safeBaseStart === rangeStart) {
      // 相对范围顶层条目：basename 即完整相对路径，避免重复扫描
      const baseScore = scoreTokenMatchRange(
        tok,
        lowerPath,
        rangeStart,
        end,
        'fuzzy',
        alignedOrig,
        chars,
      );
      if (baseScore === null) return null;
      totalScore += baseScore * BASENAME_WEIGHT;
      continue;
    }

    // 先做全范围快速剪枝：不命中全范围的词元必然不命中其后缀 basename
    const pathScore = scoreTokenMatchRange(
      tok,
      lowerPath,
      rangeStart,
      end,
      'fuzzy',
      alignedOrig,
      chars,
    );
    if (pathScore === null) return null;

    if (hasSlash) {
      totalScore += pathScore;
      allInBasename = false;
      continue;
    }

    const baseScore = scoreTokenMatchRange(
      tok,
      lowerPath,
      safeBaseStart,
      end,
      'fuzzy',
      alignedOrig,
      chars,
    );
    if (baseScore !== null) {
      totalScore += baseScore * BASENAME_WEIGHT;
    } else {
      totalScore += pathScore;
      allInBasename = false;
    }
  }

  if (allInBasename) {
    totalScore += ALL_BASENAME_BONUS;
  }

  return totalScore;
}

/**
 * 路径专项匹配打分：支持显式 `dirPrefix`、尾 `/` 目录范围限定、basename 加权与
 * 跨仓自由 `/` 路径打分（R4）。返回正数或 0 表示命中，`null` 表示未命中。
 */
export function scorePathMatch(
  query: string,
  candidate: PathCandidate,
  opts?: { dirPrefix?: string },
): number | null {
  const parsed = parsePathQuery(query, opts?.dirPrefix);
  return scoreParsedPath(parsed, candidate);
}

/** 自然序比较（码元序保底，保证跨 locale 完全确定性） */
function compareNaturalPath(a: string, b: string): number {
  const nat = NATURAL_COLLATOR.compare(a, b);
  if (nat !== 0) return nat;
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/** 规整 limit：正整数/0 有效，undefined / NaN / Infinity 视为不截断 */
function normalizeLimit(limit: number | undefined): number | undefined {
  if (limit === undefined || !Number.isFinite(limit)) return undefined;
  return limit <= 0 ? 0 : Math.floor(limit);
}

/**
 * 有界 Top-K 堆操作（以 compare(a, b) < 0 表示 a 优于 b，堆顶始终存放当前最差元素）：
 * 大集合下避免收集并全排全部命中项，同时输出与全量排序截取完全一致。
 */
function heapSiftUp<E>(heap: E[], idx: number, compare: (a: E, b: E) => number): void {
  let i = idx;
  while (i > 0) {
    const parent = (i - 1) >>> 1;
    if (compare(heap[i]!, heap[parent]!) > 0) {
      const tmp = heap[parent]!;
      heap[parent] = heap[i]!;
      heap[i] = tmp;
      i = parent;
    } else {
      break;
    }
  }
}

function heapSiftDown<E>(heap: E[], idx: number, compare: (a: E, b: E) => number): void {
  const len = heap.length;
  let i = idx;
  while (true) {
    const left = (i << 1) + 1;
    if (left >= len) break;
    let worst = left;
    const right = left + 1;
    if (right < len && compare(heap[right]!, heap[left]!) > 0) {
      worst = right;
    }
    if (compare(heap[worst]!, heap[i]!) > 0) {
      const tmp = heap[i]!;
      heap[i] = heap[worst]!;
      heap[worst] = tmp;
      i = worst;
    } else {
      break;
    }
  }
}

function heapPushBounded<E>(
  heap: E[],
  entry: E,
  limit: number,
  compare: (a: E, b: E) => number,
): void {
  if (heap.length < limit) {
    heap.push(entry);
    heapSiftUp(heap, heap.length - 1, compare);
  } else if (compare(entry, heap[0]!) < 0) {
    heap[0] = entry;
    heapSiftDown(heap, 0, compare);
  }
}

interface ScoredRecord<T> {
  item: T;
  score: number;
  index: number;
}

/**
 * 多字段记录批量模糊过滤与排序：
 * - 空/纯空白查询保留调用方原序并按 `limit` 截取；
 * - 非空查询全量打分后取最优前 `limit` 条，并精确返回 `totalMatched`。
 */
export function fuzzyFilterRecords<T>(
  items: readonly T[],
  query: string,
  getFields: (item: T) => readonly SearchField[],
  opts?: { limit?: number; tieBreak?: (a: T, b: T) => number },
): FuzzyFilterResult<T> {
  const limit = normalizeLimit(opts?.limit);
  const tokens = tokenizeQuery(normalizeSearchText(query));

  if (tokens.length === 0) {
    if (limit === 0) {
      return { items: [], totalMatched: items.length };
    }
    const emptyTieBreak = opts?.tieBreak;
    if (emptyTieBreak === undefined) {
      const out = limit === undefined ? items.slice() : items.slice(0, limit);
      return { items: out, totalMatched: items.length };
    }
    const sorted = items.slice().sort(emptyTieBreak);
    const out = limit !== undefined && sorted.length > limit ? sorted.slice(0, limit) : sorted;
    return { items: out, totalMatched: items.length };
  }

  const tokenCharsList = tokens.map(splitTokenChars);
  const tieBreak = opts?.tieBreak;
  const compare = (a: ScoredRecord<T>, b: ScoredRecord<T>): number => {
    if (b.score !== a.score) return b.score - a.score;
    if (tieBreak !== undefined) {
      const tb = tieBreak(a.item, b.item);
      if (tb !== 0) return tb;
    }
    return a.index - b.index;
  };

  const useHeap = limit !== undefined && limit > 0 && items.length > limit * 4;
  const bucket: ScoredRecord<T>[] = [];
  let totalMatched = 0;

  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    const score = scoreRecordTokens(tokens, tokenCharsList, getFields(item));
    if (score === null) continue;
    totalMatched++;

    if (limit === 0) continue;
    if (useHeap) {
      // 堆满且分数严格落后堆顶时免包装直接跳过
      if (bucket.length === limit && score < bucket[0]!.score) continue;
      heapPushBounded(bucket, { item, score, index: i }, limit, compare);
    } else {
      bucket.push({ item, score, index: i });
    }
  }

  if (limit === 0 || bucket.length === 0) {
    return { items: [], totalMatched };
  }

  bucket.sort(compare);
  const count = limit !== undefined && bucket.length > limit ? limit : bucket.length;
  const out = new Array<T>(count);
  for (let i = 0; i < count; i++) {
    out[i] = bucket[i]!.item;
  }
  return { items: out, totalMatched };
}

interface ScoredPath<T extends PathCandidate> {
  item: T;
  score: number;
  index: number;
}

/** 空查询 / 尾 `/` 空后缀路径默认排序：depth ASC → isDirectory DESC → 自然序 → 码元序 */
function compareEmptyPath(a: PathCandidate, b: PathCandidate): number {
  if (a.depth !== b.depth) return a.depth - b.depth;
  if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
  return compareNaturalPath(a.path, b.path);
}

/** 非空查询路径排序：score DESC → depth ASC → isDirectory DESC → 路径更短 → 自然序 → 码元序 */
function compareScoredPath<T extends PathCandidate>(a: ScoredPath<T>, b: ScoredPath<T>): number {
  if (b.score !== a.score) return b.score - a.score;
  const ai = a.item;
  const bi = b.item;
  if (ai.depth !== bi.depth) return ai.depth - bi.depth;
  if (ai.isDirectory !== bi.isDirectory) return ai.isDirectory ? -1 : 1;
  if (ai.path.length !== bi.path.length) return ai.path.length - bi.path.length;
  const nat = compareNaturalPath(ai.path, bi.path);
  if (nat !== 0) return nat;
  return a.index - b.index;
}

/**
 * 路径集合批量模糊过滤与排序（供后台文件索引、兜底扫盘与渲染层共用）：
 * - 空查询或尾 `/` 空后缀按 `depth ASC → isDirectory DESC → 自然序` 截取；
 * - 非空查询全量打分，大集合命中自动使用有界 Top-K 堆避免冗余排序与分配。
 */
export function fuzzyFilterPaths<T extends PathCandidate>(
  items: readonly T[],
  query: string,
  opts?: { limit?: number; dirPrefix?: string },
): FuzzyFilterResult<T> {
  const parsed = parsePathQuery(query, opts?.dirPrefix);
  if (parsed.kind === 'invalid') {
    return { items: [], totalMatched: 0 };
  }

  const limit = normalizeLimit(opts?.limit);
  const useHeap = limit !== undefined && limit > 0 && items.length > limit * 4;

  if (parsed.kind === 'empty') {
    const prefix = parsed.prefixWithSlash;
    const hasPrefix = prefix.length > 0;
    const bucket: T[] = [];
    let totalMatched = 0;

    for (let i = 0; i < items.length; i++) {
      const candidate = items[i]!;
      if (
        hasPrefix &&
        (candidate.lowerPath.length <= prefix.length || !candidate.lowerPath.startsWith(prefix))
      ) {
        continue;
      }
      totalMatched++;

      if (limit === 0) continue;
      if (useHeap) {
        // 堆满且深度严格大于堆顶时直接剪枝，免去自然序比较开销
        if (bucket.length === limit && candidate.depth > bucket[0]!.depth) continue;
        heapPushBounded(bucket, candidate, limit, compareEmptyPath);
      } else {
        bucket.push(candidate);
      }
    }

    if (limit === 0 || bucket.length === 0) {
      return { items: [], totalMatched };
    }

    bucket.sort(compareEmptyPath);
    const result = limit !== undefined && bucket.length > limit ? bucket.slice(0, limit) : bucket;
    return { items: result, totalMatched };
  }

  const bucket: ScoredPath<T>[] = [];
  let totalMatched = 0;

  for (let i = 0; i < items.length; i++) {
    const candidate = items[i]!;
    const score = scoreParsedPath(parsed, candidate);
    if (score === null) continue;
    totalMatched++;

    if (limit === 0) continue;
    if (useHeap) {
      if (bucket.length === limit) {
        const worst = bucket[0]!;
        if (score < worst.score) continue;
        if (score === worst.score) {
          const wi = worst.item;
          if (candidate.depth > wi.depth) continue;
          if (candidate.depth === wi.depth) {
            if (!candidate.isDirectory && wi.isDirectory) continue;
            if (candidate.isDirectory === wi.isDirectory && candidate.path.length > wi.path.length) {
              continue;
            }
          }
        }
      }
      heapPushBounded(bucket, { item: candidate, score, index: i }, limit, compareScoredPath);
    } else {
      bucket.push({ item: candidate, score, index: i });
    }
  }

  if (limit === 0 || bucket.length === 0) {
    return { items: [], totalMatched };
  }

  bucket.sort(compareScoredPath);
  const count = limit !== undefined && bucket.length > limit ? limit : bucket.length;
  const out = new Array<T>(count);
  for (let i = 0; i < count; i++) {
    out[i] = bucket[i]!.item;
  }
  return { items: out, totalMatched };
}
