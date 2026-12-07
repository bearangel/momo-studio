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
// 去掉完全相同的重复项、收拢空白。星期段数值域是 0–7：单值的 7 归一成 0；区间
// 端点按 0–7 判方向并展开，端点的 7 原样保留在归一串里（展开值里的 7 映射成 0）。
// 区间与步长原样保留（`5-5` 不收成 `5`、连续列表不压缩成区间、`8-18/2` 不展开成
// 列表）——归一串要原样入库回读；fields 里的数值集合才是展开后的结果。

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

// 月份 / 星期缩写（大小写不敏感；只在各自的段里认——日段写 MON 是不支持的写法）。
// 查表用 Map：普通对象下标查表会踩原型链，constructor / __proto__ 会被当成合法缩写
const MONTH_NAMES = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MONTH_ALIASES = new Map<string, number>(
  MONTH_NAMES.map((name, i): [string, number] => [name, i + 1]),
);
// 星期缩写 → 数值判定域 0–7 里的原始值（sun = 7；单值归一时再映射成 0，
// 所以 SAT-SUN 是「周六到周日」6-7，SUN 单写归一成 0）
const DOW_ALIASES = new Map<string, number>([
  ['sun', 7],
  ['mon', 1],
  ['tue', 2],
  ['wed', 3],
  ['thu', 4],
  ['fri', 5],
  ['sat', 6],
]);

/** 段定义：报错文案的字段名、取值范围、缩写表在此单点维护（顺序即第 1–5 段） */
interface SegmentDef {
  /** 对应 CronFields 的键 */
  readonly field: keyof CronFields;
  /** 报错文案里的字段名（「第 N 段（…）」括号里也用它） */
  readonly label: string;
  /** 名义下限（越界报错文案显示用） */
  readonly min: number;
  /** 名义上限（越界报错文案显示用） */
  readonly max: number;
  /** 数值判定域上限：星期段按 0–7 判（7 与 0 同义），其余段等于 max */
  readonly rawMax: number;
  /** 本段可识别的英文缩写 → 原始数值（仅月 / 星期段非 null） */
  readonly aliases: ReadonlyMap<string, number> | null;
  /** 星期段：单值 7 归一成 0；区间展开值里的 7 也映射成 0 */
  readonly sundaySeven: boolean;
}

const SEGMENT_DEFS: readonly SegmentDef[] = [
  { field: 'minutes', label: '分钟', min: 0, max: 59, rawMax: 59, aliases: null, sundaySeven: false },
  { field: 'hours', label: '小时', min: 0, max: 23, rawMax: 23, aliases: null, sundaySeven: false },
  { field: 'daysOfMonth', label: '日', min: 1, max: 31, rawMax: 31, aliases: null, sundaySeven: false },
  { field: 'months', label: '月', min: 1, max: 12, rawMax: 12, aliases: MONTH_ALIASES, sundaySeven: false },
  { field: 'daysOfWeek', label: '星期', min: 0, max: 6, rawMax: 7, aliases: DOW_ALIASES, sundaySeven: true },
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

/** 值记号 → 原始数值（不代做 7→0）：纯数字直接取，否则查本段缩写表（Map 查自有键） */
function resolveValue(def: SegmentDef, token: string): number | null {
  if (/^\d+$/.test(token)) return parseInt(token, 10);
  return def.aliases?.get(token.toLowerCase()) ?? null;
}

/** 段内不认识的写法——报错带段序号与原文（如：第 3 段（日）里有不支持的写法「L」） */
function unsupportedItem(segNo: number, label: string, raw: string): string {
  return `第 ${segNo} 段（${label}）里有不支持的写法「${raw}」`;
}

/**
 * 解析单个列表项。支持裸 `*`、星号带步长、单值 `a`、`a/n`（a 到段上限、步长 n）、
 * 区间 `a-b` 与 `a-b/n`。校验次序：写法 → 步长（> 0 且为安全整数）→ 越界 →
 * 区间方向，首个错误即返回。
 * 星期段数值域 0–7：单值 7 归一成 0；区间端点按 0–7 判，端点的 7 原样保留。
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
    // 超出安全整数的步长（如 21 位数字）会让归一串出现科学计数法，读侧认不出来
    if (!Number.isSafeInteger(n)) return { ok: false, error: '步长超出支持的范围' };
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
    // 单值 a（带步长即 a/n——a 到段上限、步长 n）；星期段数值域 0–7，7 与 0 同义
    const value = resolveValue(def, base);
    if (value === null) return { ok: false, error: unsupportedItem(segNo, def.label, raw) };
    if (value < def.min || value > def.rawMax) {
      // 越界报错文案沿用各段名义上限（星期段显示 0–6）
      return { ok: false, error: `${def.label} ${value} 超出 ${def.min}–${def.max}` };
    }
    const v = def.sundaySeven && value === 7 ? 0 : value;
    return {
      ok: true,
      item: {
        text: step === null ? String(v) : `${v}/${step}`,
        start: v,
        values: step === null ? [v] : expand(v, def.max, step),
      },
    };
  }
  // 区间 a-b（可带步长）：端点按本段数值判定域（星期段 0–7）判范围与方向，
  // 展开值里的 7（周日）映射成 0；归一串端点原样保留（如 SAT-SUN → 6-7）
  const a = resolveValue(def, base.slice(0, dash));
  const b = resolveValue(def, base.slice(dash + 1));
  if (a === null || b === null) return { ok: false, error: unsupportedItem(segNo, def.label, raw) };
  const shown = `${a}–${b}`;
  if (a < def.min || a > def.rawMax || b < def.min || b > def.rawMax) {
    return { ok: false, error: `${def.label}的区间 ${shown} 超出 ${def.min}–${def.max}` };
  }
  if (a > b) return { ok: false, error: `${def.label}的区间 ${shown} 需从小到大` };
  const values = expand(a, b, step ?? 1).map((v) => (def.sundaySeven && v === 7 ? 0 : v));
  return {
    ok: true,
    item: {
      text: step === null ? `${a}-${b}` : `${a}-${b}/${step}`,
      start: a,
      values,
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
 * 缩写转数字、星期的 7 转 0（单值 7 → 0；区间端点 7 原样保留）、列表项按起始值
 * 排序去重、收拢空白；区间与步长原样保留。任何一段非法即返回人话报错（首个
 * 错误优先）。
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

// ---------------------------------------------------------------------------
// 推算引擎（设计 R3）：cron 语义的「下一个匹配时刻」与规则串分族
// ---------------------------------------------------------------------------

/** 间隔族的时间单位（`every:<n><单位>`） */
export type RecurrenceUnit = 'm' | 'h' | 'd';

/** 规则串解析出的可执行计划：间隔族直接加时段；cron 族交给推算引擎 */
export type RecurrencePlan =
  | { family: 'interval'; everyN: number; unit: RecurrenceUnit }
  | { family: 'cron'; expression: string }; // 归一后的 5 段，不含 cron: 前缀

/** 三族识别的产物：间隔族带原始次数（尚未判域）；cron 族带 parseCron 结果（可能不 ok） */
type RecognizedRule =
  | { kind: 'interval'; n: number; unit: RecurrenceUnit }
  | { kind: 'cron'; parsed: CronParse };

/**
 * 内部：三族识别（不 trim，由调用方决定传什么串）。返回 null = 不是任何一族。
 * 识别顺序：`every:` → `cron:` → 旧编码 `daily@` / `weekly@`——旧编码在此换算成
 * cron 表达式再交 parseCron（设计 R1 / R3），换算后越界的数值（如 `daily@25:00`、
 * `daily@09:60`）由 parseCron 拒绝，与旧实现同一判定域；`weekly@` 的星期只认
 * 0–6（与旧实现同值域，7 及以上判非法，存量库里这类串改前本就不续期，不因升级
 * 开始续期）。各族正则都锚定原文首尾（入参是 string，本函数不 trim，是否 trim
 * 由调用方决定——读侧传 `rule ?? ''`：纯空白落到底部返回 null，带首尾空白的串
 * 也与旧 nextRun 一致判非法；写侧传 trim 后的串）。
 * 三族的正则、换算模板与间隔下限本文件内只此一份（renderer 的镜像按计划在
 * Task 9 整文件复制；在此之前 `renderer/src/lib/recurrence.ts` 里是待重写的
 * 旧实现）——读侧（parseRecurrenceRule）与写侧（validateRecurrenceRule）共用，
 * 两侧值域不会漂移。
 */
function recognizeRule(text: string): RecognizedRule | null {
  const ev = /^every:(\d+)([mhd])$/.exec(text);
  if (ev) {
    const n = parseInt(ev[1] ?? '', 10);
    const unit = ev[2] ?? '';
    if (unit !== 'm' && unit !== 'h' && unit !== 'd') return null;
    return { kind: 'interval', n, unit };
  }
  if (text.startsWith('cron:')) {
    // 表达式部分（首尾与段间空白）由 parseCron 收拢，落库存归一串
    return { kind: 'cron', parsed: parseCron(text.slice(5)) };
  }
  const dv = /^daily@(\d{1,2}):(\d{2})$/.exec(text);
  if (dv) {
    // daily@HH:mm → <分> <时> * * *
    return { kind: 'cron', parsed: parseCron(`${dv[2] ?? ''} ${dv[1] ?? ''} * * *`) };
  }
  const wv = /^weekly@([0-6]),(\d{1,2}):(\d{2})$/.exec(text);
  if (wv) {
    // weekly@D,HH:mm → <分> <时> * * <星期>
    return { kind: 'cron', parsed: parseCron(`${wv[3] ?? ''} ${wv[2] ?? ''} * * ${wv[1] ?? ''}`) };
  }
  return null;
}

/** 间隔族单位 → 毫秒（单点换算：间隔合法性判定与 nextRun 的间隔分支同用一份） */
const UNIT_MS: Record<RecurrenceUnit, number> = { m: 60_000, h: 3_600_000, d: 86_400_000 };

/** Date 的最大时间戳（8.64×10¹⁵ 毫秒）：间隔 n × 单位毫秒不得超过它，否则推不出合法时刻 */
const MAX_INTERVAL_MS = 8_640_000_000_000_000;

/**
 * 间隔次数的合法域（单点，读 / 写两侧共用）：≥ 1 的安全整数，且 n × 单位毫秒
 * 不超过 Date 上限（如 every:9007199254740991m 是安全整数，乘上 60_000 已超限）。
 * 非 null 即人话报错——写侧直接展示；读侧非 null 一律判非法（写入口拒收的串
 * 读侧也读不出来）。n 是纯数字串的 parseInt 结果（恒 ≥ 0），两条数值分支互斥。
 */
function intervalCountError(n: number, unit: RecurrenceUnit): string | null {
  if (n < 1) return '间隔需大于 0';
  if (!Number.isSafeInteger(n) || n * UNIT_MS[unit] > MAX_INTERVAL_MS) return '间隔数值超出支持的范围';
  return null;
}

/**
 * 规则串 → 可执行计划；null / 非法 → null（全程不抛错）。识别交给
 * recognizeRule（传 `rule ?? ''`，保持不 trim）；间隔次数经 intervalCountError
 * 判域（0、非安全整数、乘单位毫秒超 Date 上限都判非法）；cron 族 parseCron
 * 不过判 null。
 */
export function parseRecurrenceRule(rule: string | null): RecurrencePlan | null {
  const recognized = recognizeRule(rule ?? '');
  if (recognized === null) return null;
  if (recognized.kind === 'interval') {
    if (intervalCountError(recognized.n, recognized.unit) !== null) return null;
    return { family: 'interval', everyN: recognized.n, unit: recognized.unit };
  }
  if (!recognized.parsed.ok) return null;
  return { family: 'cron', expression: recognized.parsed.expression };
}

/** 5 年窗口按天推进的天数上限：366×5 + 2，任何 5 年（含两个闰日）都够 */
const NEXT_RUN_MAX_DAYS = 366 * 5 + 2;

/**
 * 严格晚于 from 的下一个匹配时刻（毫秒）；非法表达式、from 不是有限数、
 * 或 5 年内无解 → null（不抛错）。
 *
 * 算法：从 from 所在的本地日期起逐日向后——本地日期运算（`new Date(年, 月, 日+1)`
 * 的规范化翻月翻年），不做毫秒累加 24 小时，避免夏令时日的整点偏移。某天是否
 * 匹配：先看月字段；再看日——日与周都不是 `*` 时任一匹配即算（cron 语义取
 * 「或」），否则看被限制的那一个，都是 `*` 则每天匹配。匹配日里遍历分钟集合 ×
 * 小时集合的**全部**候选，取严格大于 from 的**最小**时间戳——不能按升序取首个
 * 命中：夏令时半小时换挡的时区里钟面 → 时刻的映射不单调（如豪勋爵岛 2026-10-04
 * 02:29 映射 15:59Z、02:30 映射 15:30Z），升序首个命中会跳过早一次。候选至多
 * minutes × hours ≤ 1440 个，代价可忽略。
 *
 * 夏令时（2026-12-07 实测，Electron node 模式 / V8）：不存在的钟面时刻（春季
 * 缺口）由 Date 构造顺延为缺口后的时刻；重复出现的钟面时刻（秋季重叠）默认取
 * 先出现的一次（DST 偏移那次）——正合本引擎口径，无需显式取边。
 */
export function nextCronRun(from: number, expression: string): number | null {
  if (!Number.isFinite(from)) return null;
  const parsed = parseCron(expression);
  if (!parsed.ok) return null;
  const { minutes, hours, daysOfMonth, months, daysOfWeek } = parsed.fields;

  // from 所在的本地日期（年 / 月（0 起）/ 日）
  const start = new Date(from);
  let year = start.getFullYear();
  let month = start.getMonth();
  let day = start.getDate();
  for (let visited = 0; visited < NEXT_RUN_MAX_DAYS; visited += 1) {
    // 月字段（months 为 null = '*'；fields.months 的值域是 1–12）
    if (months === null || months.includes(month + 1)) {
      // 日与周都受限 → 任一命中即算；只受限一个 → 看被限制的（另一个恒 true）
      const domOk = daysOfMonth === null || daysOfMonth.includes(day);
      const dowOk = daysOfWeek === null || daysOfWeek.includes(new Date(year, month, day).getDay());
      const dayOk = daysOfMonth !== null && daysOfWeek !== null ? domOk || dowOk : domOk && dowOk;
      if (dayOk) {
        // 全部候选取严格晚于 from 的最小值（升序首个命中会在换挡区跳过早一次）
        let best: number | null = null;
        for (const hour of hours) {
          for (const minute of minutes) {
            const at = new Date(year, month, day, hour, minute).getTime();
            if (at > from && (best === null || at < best)) best = at;
          }
        }
        if (best !== null) return best;
      }
    }
    // 推进到下一天（本地日期运算；翻月翻年由 Date 规范化处理）
    const nextDay = new Date(year, month, day + 1);
    year = nextDay.getFullYear();
    month = nextDay.getMonth();
    day = nextDay.getDate();
  }
  return null;
}

/**
 * 接连 count 个下一次运行时刻：间隔族 = from + k·n·单位（k = 1…count）；
 * cron 族 = 从 from 起逐个推进（每个都严格晚于前一个）。规则解析不了、
 * count 不是正整数、from 不是有限数 → []（不抛错）；cron 族推到 5 年无解
 * 时提前收束（返回已得到的若干个）。
 */
export function nextRecurrenceRuns(rule: string, from: number, count: number): number[] {
  if (!Number.isInteger(count) || count < 1 || !Number.isFinite(from)) return [];
  const plan = parseRecurrenceRule(rule);
  if (plan === null) return [];
  if (plan.family === 'interval') {
    const step = plan.everyN * UNIT_MS[plan.unit];
    const runs: number[] = [];
    for (let k = 1; k <= count; k += 1) runs.push(from + k * step);
    return runs;
  }
  const runs: number[] = [];
  let cursor = from;
  for (let k = 0; k < count; k += 1) {
    const next = nextCronRun(cursor, plan.expression);
    if (next === null) break;
    runs.push(next);
    cursor = next;
  }
  return runs;
}

// ---------------------------------------------------------------------------
// 写入口校验与归一（设计 R1 / R2 / R5）：界面 / IPC / agent 工具三处落库前共用
// ---------------------------------------------------------------------------

/** 「无法识别」兜底文案：不带前缀，界面与工具报错直接展示 */
const UNRECOGNIZED_RULE =
  '无法识别的循环规则：按时间点重复请写 5 段 cron 表达式（分 时 日 月 周），按间隔重复请写成 every:30m 这样的形式';

/** 校验结果：成功带归一后应入库的规则串（空白 / 缺省 → null）；失败带人话报错 */
export type RecurrenceValidation =
  | { ok: true; rule: string | null }
  | { ok: false; error: string };

/**
 * cron 族共用关卡：parseCron 通过后做 5 年可达性检查（nextCronRun 判 null 即
 * 永不运行），两关都过才落 `cron:` + 归一串；任何一关不过都把人话报错原样带出，
 * 全程不抛错。
 */
function admitCronRule(parsed: CronParse, now: number): RecurrenceValidation {
  if (!parsed.ok) return { ok: false, error: parsed.error };
  if (nextCronRun(now, parsed.expression) === null) {
    return { ok: false, error: '这条规则在未来 5 年内没有运行时间' };
  }
  return { ok: true, rule: `cron:${parsed.expression}` };
}

/**
 * 裸输入要不要交 parseCron 判（三分支，设计附录 B：「无法识别」只给自由文本）：
 * ① 恰好 5 段的一律交——含 `?` `#` `.` 等不支持的写法也由它报具体错
 * （「第 N 段（…）里有不支持的写法」）；② 段数为 4、6、7 且每段只含数字、字母
 * 与 `*` `,` `-` `/` 的也交——段数不对的两句人话（「收到 4 段」「只支持 5 段」）
 * 由它给出；③ 其余（`daily`、`every 30m`、`每周一`、`@daily`、`every:30x`）
 * 不是 cron 的形状，「无法识别」那句带写法提示更有用。前缀族（`cron:` /
 * `every:` / 旧编码）本就由 recognizeRule 先接住，到不了这里。
 */
function looksLikeCron(text: string): boolean {
  const parts = text.split(/\s+/);
  if (parts.length === 5) return true;
  return (
    (parts.length === 4 || parts.length === 6 || parts.length === 7)
    && parts.every((part) => /^[0-9A-Za-z*,\-/]+$/.test(part))
  );
}

/**
 * 规则串写入口校验与归一（设计 R1 / R2 / R5）：把用户输入归一成应入库的形态——
 * 间隔族写 `every:<n><单位>`（十进制重写、去前导零），cron 族写 `cron:` + 归一
 * 表达式；空白 / 缺省 → rule 为 null（不重复）。分族识别与读侧共用 recognizeRule
 * （写侧先 trim 再识别、读侧不 trim——写侧收口后入库恒为规范形态，读侧的严格
 * 不会咬到存量数据），两侧值域由同一份判定保持相等。间隔次数 ≥ 1、为安全整数
 * 且 n × 单位毫秒不超 Date 上限（否则报「间隔需大于 0」/「间隔数值超出支持的
 * 范围」——超范围的 n 归一成科学计数法会读不出来）；cron 族经 admitCronRule
 * 透传 parseCron 的人话报错（如 `daily@25:00` →「小时 25 超出 0–23」）并判
 * 5 年内可达（间隔族恒有下一刻，不做此检查）。不带前缀的裸输入按 looksLikeCron
 * 的三分支交 parseCron：恰 5 段的一律交——`?` `#` 等不支持的写法由它报具体错；
 * 4、6、7 段且长得像 cron 的也交，段数不对的两句人话（设计附录 B）由它给出；
 * 其余自由文本（`每周一`、`@daily`、`daily`、`every 30m`）才落「无法识别」。
 * 全程不抛错，失败一律走返回值（规则坏不得拖垮调用方）。
 */
export function validateRecurrenceRule(rule: unknown, now?: number): RecurrenceValidation {
  // 缺省（未设置 / 清空）与空白串都表示「不重复」，落库为 null
  if (rule === null || rule === undefined) return { ok: true, rule: null };
  if (typeof rule !== 'string') return { ok: false, error: '循环规则需为字符串' };
  const trimmed = rule.trim();
  if (trimmed.length === 0) return { ok: true, rule: null };

  // 三族识别与读侧同一份（recognizeRule）：间隔族按越界方式报人话，cron 族
  // （含 cron: 前缀与旧编码换算）交 admitCronRule 透传 parseCron 的具体报错
  const recognized = recognizeRule(trimmed);
  if (recognized !== null) {
    if (recognized.kind === 'interval') {
      const countError = intervalCountError(recognized.n, recognized.unit);
      if (countError !== null) return { ok: false, error: countError };
      return { ok: true, rule: `every:${recognized.n}${recognized.unit}` };
    }
    return admitCronRule(recognized.parsed, now ?? Date.now());
  }

  // 不带任何前缀的输入（前缀族已被识别助手接住）：恰 5 段一律交 parseCron——
  // `?` `#` 等不支持的写法由它报具体错；4 / 6 / 7 段且长得像 cron 的也交，
  // 段数人话由它给出；其余自由文本「无法识别」（三分支见 looksLikeCron）
  if (looksLikeCron(trimmed)) return admitCronRule(parseCron(trimmed), now ?? Date.now());
  return { ok: false, error: UNRECOGNIZED_RULE };
}
