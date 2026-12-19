// electron/tests/agent/member-model-lookup-lock.test.ts
//
// 定义模型直读允许清单（源码读取型回归锁；spec
// docs/specs/2026-12-15-member-session-model-override-design.md §5.1「所有读取点一律经
// 解析链」/ §5.3 读取点改造清单；计划 Task 5）。
//
// 「这个成员用哪个模型」只经解析链 agent/member-model.ts 取（resolveMemberModel /
// resolveTurnModel / applyMemberModel）。本锁递归读 src/main/**/*.ts 全部源码，统计「直读」
// ——不经解析链、直接拿定义（agent_definitions）的模型字段——的三种形态：
//   A. 属性读 `<定义>.modelProviderId` / `.modelName` / `.thinkingJson`：接收者是定义类型的
//      名字——def / existing / definition / d，或驼峰分段里有 def / definition 的
//      （outcome.def、agentDef、targetDef…）；赋值左端是写，不算读
//   B. SQL 直连 `d.model_provider_id`（带表别名的定义列）
//   C. SQL 语句同时出现 agent_definitions 与 model_provider_id（无别名的定义列）
// 不算直读（豁免）：
//   - 接收者名字里带 effective：解析链产出（applyMemberModel 的返回值，约定命名 effectiveDef）
//     ——它就是「成员生效模型」本身，读它不算绕过解析链
//   - SQL 里解析链的投影写法 CASE WHEN m.model_provider_id IS NOT NULL AND m.model_name IS
//     NOT NULL THEN m.<列> ELSE d.<同列> END（列 = model_provider_id 或 model_name，两处常量
//     同一判据——供应商列与模型名列都算）：**按文件登记**（下方 PROJECTION_SITES，任务 5 评审
//     Minor #2——此前 COALESCE 全局豁免，任何文件写出同形都不受约束；逐列 COALESCE 在半截行上
//     还与解析链口径不一致，任务 6 统一后不再豁免）。模型名列的投影也计次：它若被改成逐列
//     COALESCE 或换了判据，登记的次数对不上即红（终审修复波 M7——此前只登记供应商列）
//   - 注释
// 断言**双向**：命中文件集合及各文件的命中数恰为下方允许清单——
//   - 清单外的文件出现直读即红：新增读取点必须改走解析链（确属「定义」这一层的消费面，
//     经评审裁定后登记进清单）
//   - 清单内的文件命中数变了也红：改走解析链之后必须从清单移除——清单不许过期
// 投影写法同样双向：没登记的文件写了即红；登记的出现次数变了也红。
// 扫描面不含 storage/migrations/（建表与回填语句点名列是它们的本职）。
//
// 已知盲区（正则锁的边界，评审时靠人）：SQL 用字符串拼接分段时按每一段字面量判，只含列名的
// 那一段不算；接收者叫别的名字（如 target、node）的属性读，A 的名字规则碰不到——
// 新增读取点请直接走解析链，不要给变量换名字绕锁。
//
// 仓库先例：tests/agent/runner-lookup-lock.test.ts（允许清单 + 命中数）。
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const SRC_MAIN = path.resolve(__dirname, '../../src/main');

/** 扫描面不含的目录（相对 src/main 的 posix 路径前缀）：迁移的建表 / 回填语句 */
const EXCLUDED_PREFIXES = ['storage/migrations/'];

/**
 * 允许清单：文件（相对 src/main 的 posix 路径）→ 期望的直读命中数。
 * 改动清单里的文件时若命中数变了，先问自己是「确属定义层的新消费面」还是「该走解析链」。
 */
const ALLOWED: Record<string, { hits: number; note: string }> = {
  // ── 解析链自身与它的清单投影 ──
  'agent/member-model.ts': { hits: 1, note: '解析链：「成员配置 ?? 定义」那一条 JOIN' },
  'agent/agent-queries.ts': {
    hits: 1,
    note: '成员清单的投影（MEMBER_ROW_SELECT 的 def_* 别名列；契约用例锁它与解析链逐值一致）',
  },
  // ── 「定义」这一层的合法消费面：读写的就是定义本身，不是某个成员的生效模型 ──
  'agent/crud.ts': { hits: 10, note: '定义的写入与合并（saveAgentDefinition / updateAgentDefinition）' },
  'agent/builtin.ts': { hits: 3, note: '内置定义同步时保留既有模型' },
  'agent/preset.ts': { hits: 2, note: '预置启用时把模型写进定义' },
  'plugin/agent-sync.ts': { hits: 5, note: '插件重注册时沿用定义上已有的模型' },
  'hub/publish.ts': { hits: 3, note: '把定义序列化成 manifest（发布的是模板）' },
  'hub/mirror-applier.ts': {
    hits: 5,
    note: '镜像落位复用既有 custom 定义时保留目标本机已配的模型绑定与思维配置（D4 自愈①：读定义自身的供应商、模型名、思维配置，写回同一份）；'
      + '模型配平链与自愈②读成员行的生效模型、写成员覆盖，不读不写定义的模型',
  },
  'agent/spawn-helpers.ts': {
    hits: 12,
    note: 'buildSpawnOpts / resolveThinkingConfig 消费入参的「有效定义」——拉起链已先把成员配置压上去',
  },
  'agent/ipc.handlers.ts': {
    hits: 3,
    note: '成员刚建立、必然还没有成员配置的两个入口（agent:addMember / agent:enablePreset），以及 agent:start 的模板兜底判定；'
      + '兜底回写后拉起与密钥解析用的都是带上回写值的有效定义（effectiveDef，不算直读）',
  },
  'agent/provider-crud.ts': {
    hits: 3,
    note: '删除供应商的引用清点（§12）：定义 / 成员配置两条阻断查询 + 会话临时一条（不阻断，删除前清点、自动清除后落「已恢复默认」行）',
  },
  'agent/resource-ops.ts': {
    hits: 3,
    note: '定义自身的模型值，不是某个成员的生效模型：resource_list 的 agents 段报定义有没有配模型（modelConfigured），describe_agent 的 definition 段报定义上的模型两个字段；'
      + '成员实际使用的模型（model / modelOverride）经解析链取',
  },
};

/**
 * 允许写「成员配置 ?? 定义」SQL 投影的文件（相对 src/main 的 posix 路径）→ 期望的出现次数。
 * 住叶子模块（import 不到解析链）的消费面才需要投影；别处一律经解析链取。
 */
const PROJECTION_SITES: Record<string, { count: number; note: string }> = {
  'agent/agent-model-ref.ts': {
    count: 2,
    note: '判据的两个 SQL 常量——供应商列 MEMBER_OR_DEFINITION_PROVIDER_SQL（resolveAgentModelRef 与闸门的在跑数 SQL 都引用它）与模型名列 MEMBER_OR_DEFINITION_MODEL_NAME_SQL（同一判据）',
  },
};

interface Hit {
  kind: 'property' | 'sql';
  line: number;
  text: string;
}

interface Lexed {
  /** 注释换成等长空白后的源码（字符串字面量原样留着——模板字面量的 ${} 里是真代码） */
  code: string;
  /** 字符串字面量全文（含引号；SQL 检测用） */
  strings: string[];
}

/**
 * 去注释并抽出字符串字面量。单双引号的字符串不跨行（截到行尾，防正则字面量里的引号
 * 把后面整段代码吞成「字符串」而漏检）；反引号字面量可跨行。
 */
function lex(src: string): Lexed {
  let code = '';
  const strings: string[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    const next = src[i + 1];
    if (c === '/' && next === '/') {
      while (i < src.length && src[i] !== '\n') {
        code += ' ';
        i++;
      }
      continue;
    }
    if (c === '/' && next === '*') {
      code += '  ';
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) {
        code += src[i] === '\n' ? '\n' : ' ';
        i++;
      }
      code += '  ';
      i += 2;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      const quote = c;
      let lit = quote;
      code += quote;
      i++;
      while (i < src.length) {
        const ch = src[i];
        if (ch === '\\' && i + 1 < src.length) {
          const esc = src.slice(i, i + 2);
          lit += esc;
          code += esc;
          i += 2;
          continue;
        }
        lit += ch;
        code += ch;
        i++;
        if (ch === quote) break;
        // 单双引号不跨行：到行尾还没闭合就当作正则字面量里的引号，回到代码态
        if (ch === '\n' && quote !== '`') break;
      }
      if (lit.length >= 2 && lit.endsWith(quote)) strings.push(lit);
      continue;
    }
    code += c;
    i++;
  }
  return { code, strings };
}

/** 属性读：`<接收者>.modelProviderId | .modelName | .thinkingJson`（可带 `?.`） */
const PROP_READ_RE = /\b([A-Za-z_$][\w$]*)\??\.(modelProviderId|modelName|thinkingJson)\b/g;

/**
 * 解析链在 SQL 里的投影写法：成员配置 ?? 定义，两列皆非空才算成员配置（与
 * member-model.ts memberOverrideOf 同判据）。列 = model_provider_id 或 model_name，
 * THEN 与 ELSE 必须是同一列。出现处按文件登记（PROJECTION_SITES），登记过的才从直读里
 * 摘出去。
 */
const PROJECTION_RE =
  /CASE\s+WHEN\s+m\.model_provider_id\s+IS\s+NOT\s+NULL\s+AND\s+m\.model_name\s+IS\s+NOT\s+NULL\s+THEN\s+m\.(model_provider_id|model_name)\s+ELSE\s+d\.\1\s+END/gi;

/** 接收者是不是「定义」这个类型的名字（解析链产出 effective* 不算） */
function isDefinitionReceiver(name: string): boolean {
  if (/effective/i.test(name)) return false;
  if (name === 'd' || name === 'existing') return true;
  // 驼峰 / 数字 / 下划线分段：agentDef → [agent, def]；defA → [def, a]；defaultRef → [default, ref]
  const segments = name
    .split(/(?=[A-Z0-9_])/)
    .map((s) => s.replace(/_/g, '').toLowerCase());
  return segments.includes('def') || segments.includes('definition');
}

function lineAt(code: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < code.length; i++) {
    if (code[i] === '\n') line++;
  }
  return line;
}

/** 一份源码的扫描结果：直读命中 + 投影写法的出现次数 */
interface ScanResult {
  hits: Hit[];
  projections: number;
}

/** 扫描一份源码（注释已剔除）：直读命中；投影写法逐次从字符串里摘出去并计数 */
function scanSource(src: string): ScanResult {
  const { code, strings } = lex(src);
  const hits: Hit[] = [];
  let projections = 0;
  for (const m of code.matchAll(PROP_READ_RE)) {
    if (m[1] === undefined) continue;
    if (!isDefinitionReceiver(m[1])) continue;
    // 赋值左端是写（def.modelProviderId = x），不算读
    if (/^\s*=[^=]/.test(code.slice(m.index + m[0].length))) continue;
    hits.push({ kind: 'property', line: lineAt(code, m.index), text: m[0] });
  }
  for (const lit of strings) {
    // 摘掉投影写法再看剩下的列读取（同一字面量里可能有多处投影）
    projections += (lit.match(PROJECTION_RE) ?? []).length;
    const sql = lit.replace(PROJECTION_RE, '');
    if (!/\bmodel_provider_id\b/.test(sql)) continue;
    if (!/\bd\.model_provider_id\b/.test(sql) && !/\bagent_definitions\b/.test(sql)) continue;
    hits.push({ kind: 'sql', line: lineAt(code, code.indexOf(lit)), text: lit.replace(/\s+/g, ' ') });
  }
  return { hits: hits.sort((a, b) => a.line - b.line), projections };
}

/** 递归收集 src/main 下全部 .ts 源文件（绝对路径） */
function collectSourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) collectSourceFiles(abs, out);
    else if (entry.isFile() && entry.name.endsWith('.ts')) out.push(abs);
  }
  return out;
}

describe('扫描器自检（正则失效时这里先红，而不是空集合恒绿）', () => {
  it('三种直读形态都算命中；写、解析链产出、非定义类型、注释、登记的投影写法、别的表都不算；逐列 COALESCE 算直读；投影写法两列都计次、判据或列对不上的不算', () => {
    const src = [
      'const a = def.modelProviderId;', // A
      'const b = existing?.modelName;', // A
      'const c = outcome.def.thinkingJson;', // A
      'const d2 = agentDef.modelName;', // A
      'const d3 = targetDefinition.modelProviderId;', // A
      'def.modelProviderId = "x";', // 写：不算
      'const e = effectiveDef.modelProviderId;', // 解析链产出：不算
      'const f = input.modelProviderId;', // 入参类型：不算
      'const g = defaultRef.modelName;', // 名字里碰巧有 def：不算
      '// const h = def.modelName;', // 注释：不算
      'const s1 = db.prepare(\'SELECT name FROM agent_definitions WHERE model_provider_id = ?\');', // C
      'const s2 = `SELECT m.instance_id, d.model_provider_id FROM workspace_agent_members m JOIN agent_definitions d`;', // B
      'const s5 = `SELECT CASE WHEN m.model_provider_id IS NOT NULL AND m.model_name IS NOT NULL THEN m.model_provider_id ELSE d.model_provider_id END AS p FROM workspace_agent_members m JOIN agent_definitions d`;', // 投影写法：不算直读，计一次投影
      'const s6 = `SELECT COALESCE(m.model_provider_id, d.model_provider_id) AS p FROM workspace_agent_members m JOIN agent_definitions d`;', // 逐列 COALESCE（半截行口径与解析链不一致）：算直读
      'const s7 = `SELECT COALESCE(m.model_provider_id, d.model_provider_id) AS p, d.model_provider_id AS q FROM workspace_agent_members m JOIN agent_definitions d`;', // 一条语句里直读与别的列并存：算一次
      'const s4 = `SELECT model_provider_id FROM workspace_agent_members`;', // 别的表：不算
      'const s8 = `SELECT CASE WHEN m.model_provider_id IS NOT NULL AND m.model_name IS NOT NULL THEN m.model_name ELSE d.model_name END AS n FROM workspace_agent_members m JOIN agent_definitions d`;', // 模型名列的投影写法：计一次投影
      'const s9 = `SELECT COALESCE(m.model_name, d.model_name) AS n FROM workspace_agent_members m JOIN agent_definitions d`;', // 模型名列改成逐列 COALESCE：不是投影写法（登记的次数对不上即红）
      'const s10 = `SELECT CASE WHEN m.model_name IS NOT NULL THEN m.model_name ELSE d.model_name END AS n FROM workspace_agent_members m JOIN agent_definitions d`;', // 判据只有一列：不是投影写法
      'const s11 = `SELECT CASE WHEN m.model_provider_id IS NOT NULL AND m.model_name IS NOT NULL THEN m.model_name ELSE d.model_provider_id END AS n FROM workspace_agent_members m JOIN agent_definitions d`;', // THEN / ELSE 不是同一列：不是投影写法，直读定义的供应商列
    ].join('\n');
    const { hits, projections } = scanSource(src);
    expect(hits.map((h) => `${h.kind}:${h.line}`)).toEqual([
      'property:1',
      'property:2',
      'property:3',
      'property:4',
      'property:5',
      'sql:11',
      'sql:12',
      'sql:14',
      'sql:15',
      'sql:20',
    ]);
    expect(projections).toBe(2);
  });
});

describe('定义模型直读允许清单（源码读取型回归锁，设计 §5.1 / §5.3）', () => {
  it('全源码扫描：直读的文件集合与各文件命中数恰为允许清单', () => {
    const files = collectSourceFiles(SRC_MAIN).sort();
    // 扫描面健全性：src/main 全树确实被覆盖（几百个源文件的量级）
    expect(files.length).toBeGreaterThan(200);

    const actual: Record<string, number> = {};
    const projectionsSeen: Record<string, number> = {};
    const violations: string[] = [];
    for (const abs of files) {
      const posix = path.relative(SRC_MAIN, abs).split(path.sep).join('/');
      if (EXCLUDED_PREFIXES.some((prefix) => posix.startsWith(prefix))) continue;
      const { hits, projections } = scanSource(fs.readFileSync(abs, 'utf8'));
      // 投影写法按文件登记（双向）：没登记的文件写了即红；登记的文件出现次数变了也红
      if (projections > 0) {
        projectionsSeen[posix] = projections;
        const site = PROJECTION_SITES[posix];
        if (!site) {
          violations.push(`${posix}: 写了「成员配置 ?? 定义」的 SQL 投影但未登记（经解析链取，或在 PROJECTION_SITES 登记）`);
        } else if (site.count !== projections) {
          violations.push(`${posix}: 期望 ${site.count} 处投影写法，实际 ${projections} 处（${site.note}）`);
        }
      }
      if (hits.length === 0) continue;
      actual[posix] = hits.length;
      const rule = ALLOWED[posix];
      if (!rule) {
        for (const h of hits) {
          violations.push(`${posix}:${h.line} 不在允许清单却直读定义的模型 → ${h.text}`);
        }
        continue;
      }
      if (hits.length !== rule.hits) {
        const detail = hits.map((h) => `${h.line}: ${h.text}`).join(' | ');
        violations.push(
          `${posix}: 期望 ${rule.hits} 处直读，实际 ${hits.length} 处（走解析链后从清单移除；确属定义层的新消费面改清单）→ ${detail}`,
        );
      }
    }
    // 反向：登记的投影文件必须存在且出现次数相符（过期条目即红）
    for (const [posix, site] of Object.entries(PROJECTION_SITES)) {
      if (projectionsSeen[posix] !== site.count) {
        violations.push(`${posix}: 在投影登记里（${site.note}）但实际出现 ${projectionsSeen[posix] ?? 0} 处（期望 ${site.count}）——登记过期，请更新`);
      }
    }
    // 反向：清单里的文件必须存在且仍有直读（过期条目即红）
    for (const [posix, rule] of Object.entries(ALLOWED)) {
      if (!(posix in actual)) {
        violations.push(`${posix}: 在允许清单里（${rule.note}）但已无直读——清单过期，请移除`);
      }
    }
    expect(violations).toEqual([]);
  });

  it('过渡条目都注明了由哪个任务移除（清单不许留下无主的豁免）', () => {
    for (const [posix, rule] of Object.entries(ALLOWED)) {
      if (rule.note.startsWith('【过渡')) {
        expect(rule.note, posix).toMatch(/任务 \d+ 移除/);
      }
    }
  });
});
