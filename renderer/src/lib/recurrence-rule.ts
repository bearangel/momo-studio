// renderer/src/lib/recurrence-rule.ts
//
// cron 表达式解析与归一（循环规则 cron 化 · 纯规则模块一）。
//
// 零依赖叶子：不 import 数据库 / electron / logger / 任何项目模块。本文件是
// electron/src/main/task/recurrence-rule.ts 的整文件复制镜像——renderer 的构建
// 不打包 electron 主进程的源码（两个 workspace），跨 workspace 复用只能整文件
// 镜像 + 同步锁：改任何一份，同一 commit 必须同步改另一份；逐字一致与行为
// 一致由 electron/tests/task/recurrence-rule-sync.test.ts 锁死。
//
// 归一只做四件事（设计附录 B）：缩写转数字、星期的 7 转 0、列表项按起始值排序并
// 去掉完全相同的重复项、收拢空白。星期段数值域是 0–7：单值的 7 归一成 0；区间
// 端点按 0–7 判方向并展开，首端点为 7 且方向不对时按 0 重试一次（SUN-MON →
// 0-1），其余端点的 7 原样保留在归一串里（展开值里的 7 映射成 0）。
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
  /** 名义下限：裸星号与其带步长写法的展开起点，也是越界报错文案的下限 */
  readonly min: number;
  /** 名义上限：裸星号、`a/n` 与星号带步长写法展开的上限（星期段的 6 是 `7/2` 这类步长展开的上限）；越界报错的上限显示 rawMax */
  readonly max: number;
  /** 数值判定域上限：星期段按 0–7 判（7 与 0 同义），其余段等于 max */
  readonly rawMax: number;
  /** 本段可识别的英文缩写 → 原始数值（仅月 / 星期段非 null） */
  readonly aliases: ReadonlyMap<string, number> | null;
  /** 星期段：单值 7 归一成 0；区间展开值里的 7 也映射成 0；同时是「区间首端点
   *  为 7 且方向不对时按 0 重试」的开关 */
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
 * 星期段数值域 0–7：单值 7 归一成 0；区间端点按 0–7 判，端点的 7 原样保留；
 * 首端点为 7 且首 > 尾时按 0 重试一次（SUN-MON、7-1 = 周日到周一）——重试后首
 * 端点即 0、尾端点经越界检查已 ≥ 0，方向必然成立，故重试不会再报「需从小到大」；
 * 这句报错只由未触发重试的区间给出。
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
      // 越界报错的范围与数值判定域同口径（星期段端点接受 0–7，显示 0–7）
      return { ok: false, error: `${def.label} ${value} 超出 ${def.min}–${def.rawMax}` };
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
  // 展开值里的 7（周日）映射成 0；归一串端点原样保留（如 SAT-SUN → 6-7），
  // 触发首端点按 0 重试的除外（SUN-MON → 0-1）
  const a = resolveValue(def, base.slice(0, dash));
  const b = resolveValue(def, base.slice(dash + 1));
  if (a === null || b === null) return { ok: false, error: unsupportedItem(segNo, def.label, raw) };
  const shown = `${a}–${b}`;
  if (a < def.min || a > def.rawMax || b < def.min || b > def.rawMax) {
    // 越界检查先于重试：SUN-8 的 8 仍报越界；范围与数值判定域同口径（星期段 0–7）
    return { ok: false, error: `${def.label}的区间 ${shown} 超出 ${def.min}–${def.rawMax}` };
  }
  // 星期段惯用写法：首端点是 7（数字 `7` 或别名 `SUN`）且首 > 尾时按 0 重试
  // 一次（「周日写段首」的 SUN-MON、7-1 = 周日到周一）。重试后首端点即 0、尾端点
  // 经越界检查已 ≥ 0，方向必然成立——「需从小到大」只由未触发重试的区间给出；
  // 不触发重试的端点 7 原样保留（如 6-7、7-7）
  const start = def.sundaySeven && a === 7 && a > b ? 0 : a;
  if (start > b) return { ok: false, error: `${def.label}的区间 ${shown} 需从小到大` };
  const values = expand(start, b, step ?? 1).map((v) => (def.sundaySeven && v === 7 ? 0 : v));
  return {
    ok: true,
    item: {
      text: step === null ? `${start}-${b}` : `${start}-${b}/${step}`,
      start,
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
    // ?? '' 仅作 noUncheckedIndexedAccess 的类型兜底（同 recognizeRule 里捕获组的兜底写法）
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
 * `daily@09:60`）由 parseCron 拒绝，值域与 cron 写入口一致；`weekly@` 的星期由
 * 正则限定在 0–6（7 及以上识别不出、判非法——存量库里这类串改前本就不续期，
 * 不因升级开始续期）。各族正则都锚定原文首尾（入参是 string，本函数不 trim，是否 trim
 * 由调用方决定——读侧传 `rule ?? ''`：纯空白落到底部返回 null，带首尾空白的串
 * 也与旧 nextRun 一致判非法；写侧传 trim 后的串）。
 * 三族的正则、换算模板与间隔下限本文件内只此一份（渲染层镜像
 * `renderer/src/lib/recurrence-rule.ts` 由镜像同步锁绑定，逐字一致）——读侧
 * （parseRecurrenceRule）与写侧（validateRecurrenceRule）共用，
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

/** 间隔族单位 → 毫秒（单点换算：间隔合法性判定与 nextRecurrenceRuns 的间隔分支用，nextRun 经它委托） */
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
 * 规则串 → 可执行计划；null / 非字符串 / 非法 → null（全程不抛错）。非字符串
 * 在入口按类型挡下、与「无法识别」同路径返回 null——交 recognizeRule 会在
 * startsWith 处抛 TypeError。识别交给 recognizeRule（不 trim）；间隔次数经
 * intervalCountError 判域（0、非安全整数、乘单位毫秒超 Date 上限都判非法）；
 * cron 族 parseCron 不过判 null。
 */
export function parseRecurrenceRule(rule: string | null): RecurrencePlan | null {
  if (typeof rule !== 'string') return null;
  const recognized = recognizeRule(rule);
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
 * 由它给出；③ 其余（`daily`、`every 30m`、`每周一`、`@daily`）不是 cron 的形状，
 * 「无法识别」那句带写法提示更有用。到这里的不只是无前缀的自由文本：前缀族里
 * 正则接不住的串（`every:30x`、`every:30 m`、坏掉的旧编码如 `daily@9:0`）
 * 识别返回 null 后照走这三分支，落 ③ 的「无法识别」；正则接住的前缀族
 * （`cron:` 全部、合法的 `every:` 与旧编码）才由 recognizeRule 先处理、
 * 到不了这里。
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
 * 5 年内可达（间隔族恒有下一刻，不做此检查）。未被 recognizeRule 接住的输入按
 * looksLikeCron 的三分支交 parseCron——不只是无前缀的自由文本：前缀族里正则接
 * 不住的串（`every:30x` 等）也到这里：恰 5 段的一律交——`?` `#` 等不支持的写法由
 * 它报具体错；4、6、7 段且长得像 cron 的也交，段数不对的两句人话（设计附录 B）
 * 由它给出；其余自由文本（`每周一`、`@daily`、`daily`、`every 30m`）才落「无法识别」。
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

  // 未被识别助手接住的输入（不只是无前缀的裸输入——前缀族里正则接不住的串也
  // 到这里）：恰 5 段一律交 parseCron——`?` `#` 等不支持的写法由它报具体错；
  // 4 / 6 / 7 段且长得像 cron 的也交，段数人话由它给出；其余自由文本「无法识别」
  // （三分支见 looksLikeCron）
  if (looksLikeCron(trimmed)) return admitCronRule(parseCron(trimmed), now ?? Date.now());
  return { ok: false, error: UNRECOGNIZED_RULE };
}

// ---------------------------------------------------------------------------
// 界面模型（设计 R4）：设置界面的模式与字段，规则串 ↔ 模型双向映射
// ---------------------------------------------------------------------------

/** 设置界面的循环规则模式 */
export type BuilderMode = 'once' | 'interval' | 'daily' | 'weekly' | 'monthly' | 'custom';

/** daily / weekly / monthly 的时间形状：固定时间点 / 小时区间段 */
export type BuilderTimeKind = 'points' | 'window';

/**
 * 设置界面的模型。用不到的成员保持默认值（数字 0 / 数组空 / 字符串空 /
 * timeKind 'points' / unit 'm'），不写成可选——消费方按 mode 读对应成员。
 */
export interface BuilderModel {
  mode: BuilderMode;
  /** interval：间隔次数 */
  everyN: number;
  /** interval：间隔单位 */
  unit: RecurrenceUnit;
  /** weekly：选中的星期（0 = 周日） */
  weekdays: number[];
  /** monthly：选中的日期（1–31） */
  monthDays: number[];
  /** daily / weekly / monthly：时间形状 */
  timeKind: BuilderTimeKind;
  /** points：小时集合 */
  hours: number[];
  /** points：分钟集合 */
  minutes: number[];
  /** window：起始时刻 'HH:mm' */
  windowStart: string;
  /** window：每隔的小时数 */
  windowEveryHours: number;
  /** window：截止时刻 'HH:mm'（截止线，未必是某次运行的时刻） */
  windowEnd: string;
  /** custom：表达式原文，不含 cron: 前缀 */
  expression: string;
}

/** 给定模式的空模型：除 mode 外全部默认值 */
export function emptyBuilderModel(mode: BuilderMode): BuilderModel {
  return {
    mode,
    everyN: 0,
    unit: 'm',
    weekdays: [],
    monthDays: [],
    timeKind: 'points',
    hours: [],
    minutes: [],
    windowStart: '',
    windowEveryHours: 0,
    windowEnd: '',
    expression: '',
  };
}

/** 两位补零：9 → '09'（HH:mm 展示用） */
function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/** 严格解析 'HH:mm'（小时 0–23、分钟 0–59，分钟须两位数字）；不合法 → null */
function parseHHmm(text: string): { hour: number; minute: number } | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(text.trim());
  if (match === null) return null;
  const hour = parseInt(match[1] ?? '', 10);
  const minute = parseInt(match[2] ?? '', 10);
  if (hour > 23 || minute > 59) return null;
  return { hour, minute };
}

/**
 * 升序数值集合 → 逗号列表，连续段压缩成区间（星期 / 日期部分用）。
 * 固定时间点的小时与分钟按设计 R4 一律逗号列表、不走这里。
 */
function formatRunList(values: number[]): string {
  const unique = [...new Set(values)].sort((a, b) => a - b);
  const parts: string[] = [];
  let index = 0;
  while (index < unique.length) {
    const start = unique[index] ?? 0;
    let end = start;
    while (index + 1 < unique.length && (unique[index + 1] ?? 0) === end + 1) {
      end = unique[index + 1] ?? end;
      index += 1;
    }
    parts.push(start === end ? String(start) : `${start}-${end}`);
    index += 1;
  }
  return parts.join(',');
}

/** 归一表达式按空白切段（归一串恒为单空格分隔的 5 段；兜底沿用 parseCron 的收拢规则） */
function splitSegments(expression: string): string[] {
  return expression.trim().split(/\s+/).filter((part) => part.length > 0);
}

/**
 * 规则串 → 界面模型（设计 R4）：先经 validateRecurrenceRule 归一（旧编码
 * `daily@` / `weekly@` 因此自然回填到对应模式），再按形状约定拆字段。
 * null / 空白 → once；库里的坏规则 → custom，表达式为去掉 cron: 前缀的原文
 * （原样保留，不再归一）；cron 族里识别不了的形状（月受限、日与周同时受限）
 * → custom。时间形状看小时段文本：单独一个区间项、步长在界面范围（1–23）内
 * 且分钟展开后只有一个值 → 时间段（windowEnd 是区间末端 = 截止线）；步长超
 * 范围的区间按固定时间点回读。全程不抛错。
 */
export function ruleToBuilder(rule: string | null): BuilderModel {
  // 非字符串（含 undefined）按空串处理：入口挡下类型，避免在 .trim() 处抛 TypeError
  const text = typeof rule === 'string' ? rule : '';
  if (text.trim().length === 0) return emptyBuilderModel('once');
  const validated = validateRecurrenceRule(text);
  if (!validated.ok || validated.rule === null) {
    // 空白已在上方接住（validated.rule === null 到不了）；坏规则走自定义露出原文
    const model = emptyBuilderModel('custom');
    model.expression = text.startsWith('cron:') ? text.slice(5) : text;
    return model;
  }
  const stored = validated.rule;
  const intervalMatch = /^every:(\d+)([mhd])$/.exec(stored);
  if (intervalMatch !== null) {
    const model = emptyBuilderModel('interval');
    model.everyN = parseInt(intervalMatch[1] ?? '', 10);
    const unit = intervalMatch[2] ?? 'm';
    model.unit = unit === 'h' ? 'h' : unit === 'd' ? 'd' : 'm';
    return model;
  }
  // cron 族：stored 恒为 cron: + 归一表达式
  const expression = stored.startsWith('cron:') ? stored.slice(5) : stored;
  const parsed = parseCron(expression);
  if (!parsed.ok) {
    // validate 已经过 parseCron——理论到不了；兜底走自定义露出原文
    const model = emptyBuilderModel('custom');
    model.expression = expression;
    return model;
  }
  const segments = splitSegments(parsed.expression);
  const hoursText = segments[1] ?? '';
  const domText = segments[2] ?? '';
  const monthText = segments[3] ?? '';
  const dowText = segments[4] ?? '';
  // 模式判定只看日 / 月 / 星期三段：三段全 * → 每天；只星期受限 → 每周；
  // 只日受限 → 每月；其余（月受限、日与周同时受限）→ 自定义
  const daily = domText === '*' && monthText === '*' && dowText === '*';
  const weekly = !daily && domText === '*' && monthText === '*' && dowText !== '*';
  const monthly = !daily && !weekly && domText !== '*' && monthText === '*' && dowText === '*';
  if (!daily && !weekly && !monthly) {
    const model = emptyBuilderModel('custom');
    model.expression = parsed.expression;
    return model;
  }
  const model = emptyBuilderModel(daily ? 'daily' : weekly ? 'weekly' : 'monthly');
  if (weekly) model.weekdays = parsed.fields.daysOfWeek ?? [];
  if (monthly) model.monthDays = parsed.fields.daysOfMonth ?? [];
  // 时间形状（设计 R4）：小时段是单独一个区间项（a-b 或 a-b/n）且步长在界面
  // 范围（1–23）内、分钟展开后只有一个值 → 时间段；步长超范围（如 8-18/24，
  // 界面生成不出这样的时间段，照原样回读会让编辑弹窗不动它直接保存也被拒）
  // 或分钟不是单值 → 固定时间点（小时 / 分钟取展开集合）
  const rangeMatch = /^(\d+)-(\d+)(?:\/(\d+))?$/.exec(hoursText);
  const rangeStep = rangeMatch === null
    ? null
    : rangeMatch[3] !== undefined
      ? parseInt(rangeMatch[3], 10)
      : 1;
  if (rangeMatch !== null && rangeStep !== null && rangeStep >= 1 && rangeStep <= 23 && parsed.fields.minutes.length === 1) {
    const startHour = parseInt(rangeMatch[1] ?? '', 10);
    const endHour = parseInt(rangeMatch[2] ?? '', 10);
    const minute = parsed.fields.minutes[0] ?? 0;
    model.timeKind = 'window';
    model.windowEveryHours = rangeStep;
    model.windowStart = `${pad2(startHour)}:${pad2(minute)}`;
    model.windowEnd = `${pad2(endHour)}:${pad2(minute)}`;
  } else {
    model.hours = parsed.fields.hours;
    model.minutes = parsed.fields.minutes;
  }
  return model;
}

/**
 * 界面模型 → 规则串（设计 R4）：校验顺序为模式自己的检查在前、时间检查在后；
 * 固定时间点的小时与分钟一律逗号列表（不压缩成区间），时间段写成单个小时区间、
 * 步长大于 1 才带 /n；起始分钟不大于截止分钟时止时 = 截止小时，否则 =
 * 截止小时 − 1，止时小于起时报「结束时间需晚于第一次运行」。拼出的表达式交
 * parseCron，用归一结果落 cron: 前缀（解析失败透传人话报错）。全程不抛错。
 */
export function builderToRule(model: BuilderModel): RecurrenceValidation {
  if (model.mode === 'once') return { ok: true, rule: null };
  if (model.mode === 'interval') {
    if (!Number.isInteger(model.everyN) || model.everyN < 1) {
      return { ok: false, error: '间隔需为大于 0 的整数' };
    }
    // 上限（安全整数 × 单位毫秒不超 Date 上限）等错误由 validateRecurrenceRule 原样透传
    return validateRecurrenceRule(`every:${model.everyN}${model.unit}`);
  }
  if (model.mode === 'custom') {
    const expression = model.expression.trim();
    if (expression.length === 0) return { ok: false, error: '请输入 cron 表达式（分 时 日 月 周）' };
    const result = validateRecurrenceRule(expression);
    if (!result.ok) return result; // parseCron 的人话报错（越界 / 写法 / 段数 / 5 年无解）原样透传
    // 通过但不是 cron 族（如误填 every:30m）→ 与空白同一句提示
    if (result.rule === null || !result.rule.startsWith('cron:')) {
      return { ok: false, error: '请输入 cron 表达式（分 时 日 月 周）' };
    }
    return result;
  }
  // daily / weekly / monthly：先模式自己的检查，再做时间的检查
  let dayPart = '*';
  if (model.mode === 'weekly') {
    const weekdays = [...new Set(model.weekdays)].sort((a, b) => a - b);
    if (weekdays.length === 0) return { ok: false, error: '请至少选择一个星期' };
    dayPart = formatRunList(weekdays);
  } else if (model.mode === 'monthly') {
    // 日期取值限 1–31，超出的丢弃；丢完为空同「未选择」
    const days = [...new Set(model.monthDays)].filter((day) => day >= 1 && day <= 31).sort((a, b) => a - b);
    if (days.length === 0) return { ok: false, error: '请至少选择一个日期' };
    dayPart = formatRunList(days);
  }
  let minutePart: string;
  let hourPart: string;
  if (model.timeKind === 'window') {
    if (!Number.isInteger(model.windowEveryHours) || model.windowEveryHours < 1 || model.windowEveryHours > 23) {
      return { ok: false, error: '每隔的小时数需为 1–23 的整数' };
    }
    const start = parseHHmm(model.windowStart);
    const end = parseHHmm(model.windowEnd);
    if (start === null || end === null) return { ok: false, error: '时间格式需为 HH:mm' };
    // 收口：起始分钟不大于截止分钟 → 止时 = 截止小时；否则 = 截止小时 − 1
    const endHour = start.minute <= end.minute ? end.hour : end.hour - 1;
    if (endHour < start.hour) return { ok: false, error: '结束时间需晚于第一次运行' };
    minutePart = String(start.minute);
    hourPart = endHour === start.hour
      ? String(start.hour)
      : `${start.hour}-${endHour}${model.windowEveryHours > 1 ? `/${model.windowEveryHours}` : ''}`;
  } else {
    const hours = [...new Set(model.hours)].sort((a, b) => a - b);
    const minutes = [...new Set(model.minutes)].sort((a, b) => a - b);
    if (hours.length === 0) return { ok: false, error: '请至少选择一个小时' };
    if (minutes.length === 0) return { ok: false, error: '请至少选择一个分钟' };
    // 固定时间点的小时与分钟一律逗号列表（设计 R4，不压缩成区间）
    minutePart = minutes.join(',');
    hourPart = hours.join(',');
  }
  const domPart = model.mode === 'monthly' ? dayPart : '*';
  const dowPart = model.mode === 'weekly' ? dayPart : '*';
  const parsed = parseCron(`${minutePart} ${hourPart} ${domPart} * ${dowPart}`);
  if (!parsed.ok) return { ok: false, error: parsed.error }; // 越界值（如小时 25）透传 parseCron 的人话
  return { ok: true, rule: `cron:${parsed.expression}` };
}

// ---------------------------------------------------------------------------
// 人话摘要（设计 R9、附录 A）：看板卡片 / 任务详情 / 设置摘要块 / agent 工具共用
// ---------------------------------------------------------------------------

/** 星期数字 → 名称（0 = 周日） */
const WEEKDAY_NAMES = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const;

/** 「周一=0 … 周日=6」的展示序位置（星期说法按周一…周六、周日的顺序排） */
function weekdayOrder(day: number): number {
  return (day + 6) % 7;
}

/**
 * 星期集合 → 基础短语（不带「每」前缀）：恰好周一到周五等连续的一段写
 * 「周一到周五」；跨周末的循环段（周五六日）也合成一段「周五到周日」；
 * `0,6` 特例「周六、周日」；全选「每天」；不连续的逐个「、」连（「周一、周三」）。
 */
function weekdayBasePhrase(weekdays: number[]): string {
  const unique = [...new Set(weekdays)].sort((a, b) => weekdayOrder(a) - weekdayOrder(b));
  const posName = (pos: number): string => WEEKDAY_NAMES[(pos + 1) % 7] ?? '';
  if (unique.length === 0) return '';
  if (unique.length === 7) return '每天';
  if (unique.length === 1) return WEEKDAY_NAMES[unique[0] ?? 0] ?? '';
  if (unique.length === 2 && unique.includes(0) && unique.includes(6)) return `${WEEKDAY_NAMES[6] ?? ''}、${WEEKDAY_NAMES[0] ?? ''}`;
  // 在展示序里找极大连续段；首段以 0 开头且末段止于 6 → 首尾相接，合并成一段跨周末表达
  const runs: number[][] = [];
  for (const day of unique) {
    const pos = weekdayOrder(day);
    const current = runs[runs.length - 1];
    if (current !== undefined && pos === (current[current.length - 1] ?? -2) + 1) current.push(pos);
    else runs.push([pos]);
  }
  const first = runs[0];
  const last = runs[runs.length - 1];
  if (runs.length >= 2 && first !== undefined && last !== undefined && first[0] === 0 && last[last.length - 1] === 6) {
    const merged = [...last, ...first];
    return `${posName(merged[0] ?? 0)}到${posName(merged[merged.length - 1] ?? 0)}`;
  }
  return runs
    .map((run) => (run.length === 1 ? posName(run[0] ?? 0) : `${posName(run[0] ?? 0)}到${posName(run[run.length - 1] ?? 0)}`))
    .join('、');
}

/**
 * weekly 模式的星期说法（对照表定值）：单个与「周六、周日」带「每」更顺口
 * （「每周一 09:00」「每周六、周日 09:00」）；连续段与多段列表不加
 * （「周一到周五 08:00–18:00」「周一、周三」）。
 */
function weekdayWeeklyPhrase(weekdays: number[]): string {
  const base = weekdayBasePhrase(weekdays);
  const count = new Set(weekdays).size;
  if (base.length === 0 || base === '每天') return base;
  if (count === 1 || (count === 2 && weekdays.includes(0) && weekdays.includes(6))) return `每${base}`;
  return base;
}

/** 日期集合 → 「1 号、15 号」 */
function dayListPhrase(days: number[]): string {
  return [...new Set(days)].sort((a, b) => a - b).map((day) => `${day} 号`).join('、');
}

/** 升序数组是否逐个 +1（单值视作连续） */
function isConsecutive(values: number[]): boolean {
  for (let i = 1; i < values.length; i += 1) {
    if ((values[i] ?? 0) !== (values[i - 1] ?? 0) + 1) return false;
  }
  return true;
}

/**
 * 分钟集合的等差步长：至少两个值、差值恒定，且「个数 × 步长 = 60」（分钟集合
 * 铺满整小时）→ 步长；否则 null。铺满整小时是跨小时网格的前提——{0,20} ×
 * {9,10} 的实际节奏在 09:20 → 10:00 处是 40 分钟，不能写成「每 20 分钟」。
 */
function minuteGridStep(minutes: number[]): number | null {
  const unique = [...new Set(minutes)].sort((a, b) => a - b);
  if (unique.length < 2) return null;
  const step = (unique[1] ?? 0) - (unique[0] ?? 0);
  if (step <= 0 || unique.length * step !== 60) return null;
  for (let i = 2; i < unique.length; i += 1) {
    if ((unique[i] ?? 0) !== (unique[i - 1] ?? 0) + step) return null;
  }
  return step;
}

/**
 * 固定时间点的时刻说法：全部时刻按时间排好后——排成规则网格（小时连续、分钟
 * 等差、且分钟个数 × 步长 = 60，即分钟集合铺满整小时）→ 「首个–末个，每 N 分钟」；
 * 不超过 6 个逐个列出（小时与分钟都是单个值时自然落成一句 HH:mm）；其余写
 * 前 6 个再报总数（「… 等 N 个时刻」）。描述不了（没有时刻）→ null。
 */
function describePointsPhrase(hours: number[], minutes: number[]): string | null {
  const sortedHours = [...new Set(hours)].sort((a, b) => a - b);
  const sortedMinutes = [...new Set(minutes)].sort((a, b) => a - b);
  if (sortedHours.length === 0 || sortedMinutes.length === 0) return null;
  const times: string[] = [];
  for (const hour of sortedHours) {
    for (const minute of sortedMinutes) {
      times.push(`${pad2(hour)}:${pad2(minute)}`);
    }
  }
  const step = minuteGridStep(sortedMinutes);
  if (step !== null && isConsecutive(sortedHours)) {
    return `${times[0] ?? ''}–${times[times.length - 1] ?? ''}，每 ${step} 分钟`;
  }
  if (times.length <= 6) return times.join('、');
  return `${times.slice(0, 6).join('、')} 等 ${times.length} 个时刻`;
}

/**
 * 时间段的时刻说法：「起–最后一次实际运行的时刻，每 N 小时运行」——「止」不是
 * 截止线，是按步数收口后最后一次真正会跑的时刻（如 30 8-17/2 最后一次是 16:30）；
 * 最后一次就落在起始小时时只写起始（0 8-9/2 只跑 08:00 一次，不写「08:00–08:00」）；
 * 步长 1 写「每小时运行」。描述不了 → null。
 */
function describeWindowPhrase(windowStart: string, windowEveryHours: number, windowEnd: string): string | null {
  const start = parseHHmm(windowStart);
  const end = parseHHmm(windowEnd);
  if (start === null || end === null || !Number.isInteger(windowEveryHours) || windowEveryHours < 1) return null;
  const endHour = start.minute <= end.minute ? end.hour : end.hour - 1;
  if (endHour < start.hour) return null;
  const lastHour = start.hour + Math.floor((endHour - start.hour) / windowEveryHours) * windowEveryHours;
  if (lastHour === start.hour) return `${pad2(start.hour)}:${pad2(start.minute)}`;
  const cadence = windowEveryHours === 1 ? '每小时运行' : `每 ${windowEveryHours} 小时运行`;
  return `${pad2(start.hour)}:${pad2(start.minute)}–${pad2(lastHour)}:${pad2(start.minute)}，${cadence}`;
}

/**
 * 整条规则就是「每 N 分钟」的步长写法：分钟段是单独一个星号步长项（星号后接
 * 步长，如每 10 分钟一条的写法）且其余四段都是裸星号 → 「每 N 分钟」；
 * 分钟段也是裸星号时视作每 1 分钟（全星号规则）。其余 → null。
 */
function minuteStepOnlyPhrase(expression: string): string | null {
  const segments = splitSegments(expression);
  if (segments.length !== 5) return null;
  const minutesText = segments[0] ?? '';
  if ((segments[1] ?? '') !== '*' || (segments[2] ?? '') !== '*' || (segments[3] ?? '') !== '*' || (segments[4] ?? '') !== '*') {
    return null;
  }
  const stepMatch = /^\*\/(\d+)$/.exec(minutesText);
  if (stepMatch !== null) return `每 ${stepMatch[1] ?? ''} 分钟`;
  if (minutesText === '*') return '每 1 分钟';
  return null;
}

/**
 * 自定义模式的说法：逐段直译——月 / 日 / 星期在前（「1 月」「1 号、15 号」
 * 「每周一到周五」）、时刻在后（照固定时间点的规则；小时与分钟都是单个值时
 * 自然落成一句 HH:mm）。日与周同时受限时引擎取「或」，两段用「或」连接
 * （「1 号或周一」；星期全选 7 天时已覆盖每天，只说「每天」）。描述不了 → null
 * （调用方回落规则原文）。
 */
function describeCustomExpression(expression: string): string | null {
  const parsed = parseCron(expression);
  if (!parsed.ok) return null;
  const { months, daysOfMonth, daysOfWeek, hours, minutes } = parsed.fields;
  const parts: string[] = [];
  if (months !== null) parts.push(`${months.map((month) => `${month} 月`).join('、')}`);
  const dayPart = daysOfMonth !== null ? dayListPhrase(daysOfMonth) : null;
  const weekBase = daysOfWeek !== null ? weekdayBasePhrase(daysOfWeek) : null;
  if (dayPart !== null && weekBase !== null) {
    // 日与周同时受限：「或」连接（对照表定值「1 号或周一 09:00」，不带「每」）
    parts.push(weekBase === '每天' ? '每天' : `${dayPart}或${weekBase}`);
  } else {
    if (dayPart !== null) parts.push(dayPart);
    if (weekBase !== null) {
      if (weekBase === '每天') parts.push(weekBase);
      else parts.push(`每${weekBase}`);
    }
  }
  const time = describePointsPhrase(hours, minutes);
  if (time !== null) parts.push(time);
  return parts.length > 0 ? parts.join(' ') : null;
}

/** cron 族的界面模型 → 人话短语；描述不了 → null（调用方回落规则原文） */
function describeBuilderCron(model: BuilderModel): string | null {
  if (model.mode === 'custom') return describeCustomExpression(model.expression);
  if (model.mode !== 'daily' && model.mode !== 'weekly' && model.mode !== 'monthly') return null;
  const time = model.timeKind === 'window'
    ? describeWindowPhrase(model.windowStart, model.windowEveryHours, model.windowEnd)
    : describePointsPhrase(model.hours, model.minutes);
  if (time === null) return null;
  if (model.mode === 'daily') return `每天 ${time}`;
  if (model.mode === 'weekly') {
    const weekdays = weekdayWeeklyPhrase(model.weekdays);
    if (weekdays.length === 0) return null;
    return `${weekdays} ${time}`;
  }
  const days = dayListPhrase(model.monthDays);
  if (days.length === 0) return null;
  return `每月 ${days} ${time}`;
}

/**
 * 规则串 → 一句人话（设计 R9、附录 A）：间隔族「每 30 分钟」；cron 族走界面
 * 模型的形状（「每天 09:00」「周一到周五 08:00–18:00，每 2 小时运行」「每月
 * 1 号、15 号 09:00」），整条就是分钟步长的写法（如每 10 分钟一条的星号步长
 * 规则）直说「每 10 分钟」不绕道界面形状。校验不通过原样返回规则串，空白返回
 * 空串，描述不了回落规则原文。全程不抛错。
 */
export function describeRecurrence(rule: string): string {
  const validated = validateRecurrenceRule(rule);
  if (!validated.ok) return rule;
  if (validated.rule === null) return '';
  const plan = parseRecurrenceRule(validated.rule);
  if (plan === null) return validated.rule; // 理论到不了：validate 已通过
  if (plan.family === 'interval') {
    const unit = plan.unit === 'm' ? '分钟' : plan.unit === 'h' ? '小时' : '天';
    return `每 ${plan.everyN} ${unit}`;
  }
  const minuteStep = minuteStepOnlyPhrase(plan.expression);
  if (minuteStep !== null) return minuteStep;
  return describeBuilderCron(ruleToBuilder(validated.rule)) ?? validated.rule;
}
