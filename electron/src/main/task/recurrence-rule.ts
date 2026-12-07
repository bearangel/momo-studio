// electron/src/main/task/recurrence-rule.ts
//
// cron 表达式解析与归一（循环规则 cron 化 · 纯规则模块一）。
//
// 零依赖叶子：不 import 数据库 / electron / logger / 任何项目模块——本文件同时被
// 主进程与 agent 子进程加载，并以整文件复制的方式镜像到 renderer：改任何一份，
// 同一 commit 必须同步改另一份（见实施计划 Task 9）。后续的推算引擎 / 校验 /
// 人话摘要都在本文件追加导出。
//
// 归一只做四件事（设计附录 B）：缩写转数字、星期的 7 转 0、列表项按起始值排序并
// 去掉完全相同的重复项、收拢空白。区间与步长原样保留（`5-5` 不收成 `5`、连续
// 列表不压缩成区间、`8-18/2` 不展开成列表）——归一串要原样入库回读；fields 里
// 的数值集合才是展开后的结果。

/** cron 五段展开后的数值集合（null = 该段为裸 `*`） */
export interface CronFields {
  minutes: number[]; // 0–59，升序去重
  hours: number[]; // 0–23
  daysOfMonth: number[] | null; // null = '*'
  months: number[] | null; // 1–12
  daysOfWeek: number[] | null; // 0–6，周日 = 0（输入的 7 归一为 0）
}

/** 解析结果：成功带回归一后的 5 段串与展开集合；失败带人话报错（设计附录 B） */
export type CronParse =
  | { ok: true; expression: string; fields: CronFields }
  | { ok: false; error: string };

// 月份 / 星期缩写（大小写不敏感；只在各自的段里认——日段写 MON 是不支持的写法）
const MONTH_NAMES = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DOW_NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const MONTH_ALIASES: Record<string, number> = Object.fromEntries(
  MONTH_NAMES.map((name, i): [string, number] => [name, i + 1]),
);
const DOW_ALIASES: Record<string, number> = Object.fromEntries(
  DOW_NAMES.map((name, i): [string, number] => [name, i]),
);

/** 段定义：报错文案的字段名、取值范围、缩写表在此单点维护（顺序即第 1–5 段） */
interface SegmentDef {
  /** 对应 CronFields 的键 */
  readonly field: keyof CronFields;
  /** 报错文案里的字段名（「第 N 段（…）」括号里也用它） */
  readonly label: string;
  readonly min: number;
  readonly max: number;
  /** 本段可识别的英文缩写 → 数值（仅月 / 星期段非 null） */
  readonly aliases: Record<string, number> | null;
  /** 星期段接受 7 并归一为 0（0 与 7 都表示周日） */
  readonly sundaySeven: boolean;
}

const SEGMENT_DEFS: readonly SegmentDef[] = [
  { field: 'minutes', label: '分钟', min: 0, max: 59, aliases: null, sundaySeven: false },
  { field: 'hours', label: '小时', min: 0, max: 23, aliases: null, sundaySeven: false },
  { field: 'daysOfMonth', label: '日', min: 1, max: 31, aliases: null, sundaySeven: false },
  { field: 'months', label: '月', min: 1, max: 12, aliases: MONTH_ALIASES, sundaySeven: false },
  { field: 'daysOfWeek', label: '星期', min: 0, max: 6, aliases: DOW_ALIASES, sundaySeven: true },
];

/** 单个列表项的解析产物：text = 归一写法（区间与步长原样保留），values = 展开值 */
interface CronItem {
  readonly text: string;
  /** 排序键：起始值（裸星号与其带步长的写法取段下限） */
  readonly start: number;
  readonly values: number[];
}

type ParseFailure = { ok: false; error: string };
type ItemResult = { ok: true; item: CronItem } | ParseFailure;
type SegmentResult =
  | { ok: true; text: string; starOnly: boolean; values: number[] }
  | ParseFailure;

/** 等步长展开：from 起（含）、不超过 to（含）、步长 step */
function expand(from: number, to: number, step: number): number[] {
  const values: number[] = [];
  for (let v = from; v <= to; v += step) values.push(v);
  return values;
}

/** 值记号 → 数值：纯数字直接取（星期段的 7 归一为 0），否则查本段缩写表 */
function resolveValue(def: SegmentDef, token: string): number | null {
  if (/^\d+$/.test(token)) {
    const v = parseInt(token, 10);
    return def.sundaySeven && v === 7 ? 0 : v;
  }
  const aliased = def.aliases?.[token.toLowerCase()];
  return aliased !== undefined ? aliased : null;
}

/** 段内不认识的写法——报错带段序号与原文（如：第 3 段（日）里有不支持的写法「L」） */
function unsupportedItem(segNo: number, label: string, raw: string): string {
  return `第 ${segNo} 段（${label}）里有不支持的写法「${raw}」`;
}

/**
 * 解析单个列表项。支持裸 `*`、星号带步长、单值 `a`、`a/n`（a 到段上限、步长 n）、
 * 区间 `a-b` 与 `a-b/n`。校验次序：写法 → 步长 → 越界 → 区间方向，首个错误即返回。
 */
function parseItem(def: SegmentDef, segNo: number, raw: string): ItemResult {
  // 步长拆分：base[/step]——step 必须是纯数字且大于 0
  let base = raw;
  let step: number | null = null;
  const slash = raw.indexOf('/');
  if (slash >= 0) {
    const stepRaw = raw.slice(slash + 1);
    base = raw.slice(0, slash);
    if (!/^\d+$/.test(stepRaw)) return { ok: false, error: unsupportedItem(segNo, def.label, raw) };
    const n = parseInt(stepRaw, 10);
    if (n === 0) return { ok: false, error: '步长需大于 0' };
    step = n;
  }
  // 通配：裸 `*`（整段）或 `*/n`（段下限到上限、步长 n）
  if (base === '*') {
    return {
      ok: true,
      item: {
        text: step === null ? '*' : `*/${step}`,
        start: def.min,
        values: step === null ? expand(def.min, def.max, 1) : expand(def.min, def.max, step),
      },
    };
  }
  const dash = base.indexOf('-');
  if (dash < 0) {
    // 单值 a（带步长即 a/n——a 到段上限、步长 n）
    const v = resolveValue(def, base);
    if (v === null) return { ok: false, error: unsupportedItem(segNo, def.label, raw) };
    if (v < def.min || v > def.max) {
      return { ok: false, error: `${def.label} ${v} 超出 ${def.min}–${def.max}` };
    }
    return {
      ok: true,
      item: {
        text: step === null ? String(v) : `${v}/${step}`,
        start: v,
        values: step === null ? [v] : expand(v, def.max, step),
      },
    };
  }
  // 区间 a-b（可带步长）；a / b 都归一后再校验范围与方向
  const a = resolveValue(def, base.slice(0, dash));
  const b = resolveValue(def, base.slice(dash + 1));
  if (a === null || b === null) return { ok: false, error: unsupportedItem(segNo, def.label, raw) };
  const shown = `${a}–${b}`;
  if (a < def.min || a > def.max || b < def.min || b > def.max) {
    return { ok: false, error: `${def.label}的区间 ${shown} 超出 ${def.min}–${def.max}` };
  }
  if (a > b) return { ok: false, error: `${def.label}的区间 ${shown} 需从小到大` };
  return {
    ok: true,
    item: {
      text: step === null ? `${a}-${b}` : `${a}-${b}/${step}`,
      start: a,
      values: expand(a, b, step ?? 1),
    },
  };
}

/**
 * 解析一段：按 `,` 拆列表项逐个解析；归一串按起始值稳定排序并去掉完全相同的
 * 重复项，values 为整段展开集合（升序去重）。text 为 `*` 当且仅当整段是裸通配。
 */
function parseSegment(def: SegmentDef, segNo: number, raw: string): SegmentResult {
  const items: CronItem[] = [];
  // 空列表项（如 `1,,2`）也是不支持的写法——空串走同一条报错
  for (const part of raw.split(',')) {
    const res = parseItem(def, segNo, part);
    if (!res.ok) return res;
    items.push(res.item);
  }
  const sorted = [...items].sort((x, y) => x.start - y.start); // 稳定排序（同起始值保持原序）
  const texts: string[] = [];
  for (const item of sorted) {
    if (!texts.includes(item.text)) texts.push(item.text); // 去掉完全相同的重复项
  }
  const values = [...new Set(items.flatMap((item) => item.values))].sort((x, y) => x - y);
  return {
    ok: true,
    text: texts.join(','),
    starOnly: texts.length === 1 && texts[0] === '*',
    values,
  };
}

/**
 * 解析 5 段 cron（分 时 日 月 周），返回归一串与展开集合。归一串只做四件事：
 * 缩写转数字、星期的 7 转 0、列表项按起始值排序去重、收拢空白；区间与步长
 * 原样保留。任何一段非法即返回人话报错（首个错误优先）。
 */
export function parseCron(expression: string): CronParse {
  // 收拢空白：trim 后按连续空白切分（输入首尾与段间的多余空格都吃掉）
  const parts = expression.trim().split(/\s+/).filter((part) => part.length > 0);
  if (parts.length !== 5) {
    return {
      ok: false,
      error:
        parts.length < 5
          ? `循环规则需要 5 段（分 时 日 月 周），收到 ${parts.length} 段`
          : '只支持 5 段（分 时 日 月 周），不支持秒或年',
    };
  }
  const fields: CronFields = {
    minutes: [],
    hours: [],
    daysOfMonth: null,
    months: null,
    daysOfWeek: null,
  };
  const normalized: string[] = [];
  let segNo = 0;
  for (const def of SEGMENT_DEFS) {
    segNo += 1;
    // 段数已校验为 5、定义表也是 5 项——按位取段原始串运行时恒存在；
    // ?? '' 仅作 noUncheckedIndexedAccess 的类型兜底（惯例同 recurrence.ts）
    const res = parseSegment(def, segNo, parts[segNo - 1] ?? '');
    if (!res.ok) return res;
    normalized.push(res.text);
    // 分钟 / 小时恒为列表（裸 `*` 也展开成全段）；日 / 月 / 星期裸 `*` 记 null
    switch (def.field) {
      case 'minutes':
        fields.minutes = res.values;
        break;
      case 'hours':
        fields.hours = res.values;
        break;
      case 'daysOfMonth':
        fields.daysOfMonth = res.starOnly ? null : res.values;
        break;
      case 'months':
        fields.months = res.starOnly ? null : res.values;
        break;
      case 'daysOfWeek':
        fields.daysOfWeek = res.starOnly ? null : res.values;
        break;
    }
  }
  return { ok: true, expression: normalized.join(' '), fields };
}
