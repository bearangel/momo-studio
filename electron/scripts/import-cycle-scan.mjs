// electron/scripts/import-cycle-scan.mjs
//
// electron/src/main 静态值导入环扫描（研发门禁工具，随仓库入库——2026-12-25
// 远端会话步 1 的 Task 13a；整分支终审修复波 F3 起由 tests/scripts/import-cycle-lock.test.ts
// 机械把门：环的成员只减不增、新增环内边 0 条、环的个数不增）。
//
// 口径（一字不改）：
//   - 静态值导入：`import … from './x'`（跳过 `import type` 与「全部具名项带 type」的
//     子句）+ 值 re-export（`export { … } from` / `export * from`，纯类型 re-export 跳过）。
//   - 跳过动态 `import()`（调用期动态 import 是既有的成环豁免手法，不算静态环）。
//   - 非相对说明符（npm 包）不算边；只用 TypeScript AST 解析（不用正则）。
//   - Tarjan 强连通分量，只取规模 > 1 的分量（每个环的全部成员 + 环内有向边）。
//
// 基线（源码口径，2026-12-27 @ feat/remote-session-parity）：
//   - 4 个环：38 / 8 / 3 / 2 个成员（38 是大环；main 基线是 39——本分支让
//     im/session-naming.ts 掉出了大环）。成员与环内边的逐条清单固化在
//     tests/scripts/import-cycle-lock.test.ts 的 BASELINE_CYCLES，由本脚本的 --baseline 生成。
//   - 维护规则（AGENTS.md「远端会话」架构关键点 ⑧）：环的成员只减不增、新增环内边 0 条、
//     新模块不 import electron 运行期依赖（后者另由 tests/agent/runtime-child-electron-isolation.test.ts
//     把守）。前两条自终审修复波起由上面那份测试把门，不再靠人记得跑本脚本。
//   - 与 `electron/dist/main` 编译产物口径不是一把尺子：那份口径是编译后的 JS 依赖图
//     （条目含 .js、把调用期动态 import 的编译产物也拉进环），数字与成员都与本脚本的
//     源码口径不同——两份各记各的基线，不要互相代入。
//
// 结构：scanImportCycles() 是可被测试 import 的纯扫描（不读 process.argv、不打印、不退出）；
// parseCliArgs() 解析命令行；main() 是 CLI 入口，只在作为主模块运行时执行。类型声明在
// 同目录 import-cycle-scan.d.mts（electron 未开 allowJs，测试经它取型）。
//
// 用法（仓库根）：
//   node electron/scripts/import-cycle-scan.mjs
//   node electron/scripts/import-cycle-scan.mjs --watch path/a.ts,path/b.ts
//   node electron/scripts/import-cycle-scan.mjs --baseline
//     --watch：可选，逗号分隔的相对路径（或仓库根相对路径片段）关注清单——
//     命中任一环时逐条打印 IN CYCLE 并以退出码 1 结束（供脚本化门禁）；
//     不带参数时只打印全部环与成员（通用输出）。--watch 缺参数（末位无参数 / 后面
//     紧跟另一个选项）/ 清单为空按用法错误处理（退出码 2），不再静默空跑退 0。
//     --baseline：按测试文件 BASELINE_CYCLES 的字面量格式打印当前环（成员 + 环内有向边）
//     ——重新生成基线用。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..');
export const SRC_DIR = path.resolve(REPO_ROOT, 'electron/src/main');

function walkTs(dir) {
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walkTs(p));
    else if (ent.isFile() && p.endsWith('.ts')) out.push(p);
  }
  return out;
}

function resolveRelative(fromFile, spec, fileSet) {
  if (!spec.startsWith('.')) return null;
  const base = path.resolve(path.dirname(fromFile), spec);
  const candidates = [
    base,
    `${base}.ts`,
    path.join(base, 'index.ts'),
  ];
  for (const c of candidates) {
    const n = path.normalize(c);
    if (fileSet.has(n)) return n;
  }
  return null;
}

/** 该 import 子句是否纯类型（import type / 全部具名项带 type 且无默认与命名空间） */
function isTypeOnlyImportClause(clause) {
  if (!clause) return false; // 副作用导入是值导入
  if (clause.isTypeOnly) return true;
  if (clause.name) return false;
  if (!clause.namedBindings) return false;
  if (ts.isNamespaceImport(clause.namedBindings)) return false;
  const elems = clause.namedBindings.elements;
  return elems.length > 0 && elems.every((e) => e.isTypeOnly);
}

/** 该 export-from 是否纯类型（export type ... / 全部具名导出带 type） */
function isTypeOnlyExport(decl) {
  if (decl.isTypeOnly) return true;
  const clause = decl.exportClause;
  if (!clause) return false; // export * from 是值
  if (ts.isNamespaceExport(clause)) return false;
  const elems = clause.elements;
  return elems.length > 0 && elems.every((e) => e.isTypeOnly);
}

/**
 * 返回该文件的一步静态值导入边（按语句出现次序，同一目标只留第一条）：
 * target = 绝对规范路径，spec = 说明符原文，text = 整条语句的原文（空白压成单空格——
 * 门禁失败信息里带出来，方便直接定位到那一行）。
 */
function valueEdges(file, fileSet) {
  const source = fs.readFileSync(file, 'utf8');
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const specs = [];
  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      if (isTypeOnlyImportClause(stmt.importClause)) continue;
      specs.push(stmt);
    } else if (
      ts.isExportDeclaration(stmt) &&
      stmt.moduleSpecifier &&
      ts.isStringLiteral(stmt.moduleSpecifier)
    ) {
      if (isTypeOnlyExport(stmt)) continue;
      specs.push(stmt);
    }
  }
  const edges = [];
  const seen = new Set();
  for (const stmt of specs) {
    const spec = stmt.moduleSpecifier.text;
    const resolved = resolveRelative(file, spec, fileSet);
    if (!resolved || seen.has(resolved)) continue;
    seen.add(resolved);
    edges.push({ target: resolved, spec, text: stmt.getText(sf).replace(/\s+/g, ' ') });
  }
  return edges;
}

/**
 * 扫描 electron/src/main 的静态值导入环（纯函数：只读源码文件，不读 process.argv、不打印）。
 * 返回：fileCount（.ts 文件数）与 cycles——每个规模 > 1 的强连通分量给出
 *   members：成员（仓库根相对路径，升序）
 *   edges：环内有向边（两端点都在该环里的静态值导入；from / to 为仓库根相对路径，按 from / to 升序；
 *          spec 是说明符原文、text 是该条语句原文）
 * cycles 按规模降序、同规模按首成员路径升序。
 */
export function scanImportCycles({ srcDir = SRC_DIR, repoRoot = REPO_ROOT } = {}) {
  const files = walkTs(srcDir);
  const fileSet = new Set(files.map((f) => path.normalize(f)));
  const graph = new Map();
  const sites = new Map(); // `${from}\n${to}` → { spec, text }
  for (const f of files) {
    const from = path.normalize(f);
    const edges = valueEdges(f, fileSet);
    graph.set(from, edges.map((e) => e.target));
    for (const e of edges) sites.set(`${from}\n${e.target}`, e);
  }

  // Tarjan SCC
  let index = 0;
  const stack = [];
  const onStack = new Set();
  const indices = new Map();
  const low = new Map();
  const comps = [];

  function strongConnect(v) {
    indices.set(v, index);
    low.set(v, index);
    index += 1;
    stack.push(v);
    onStack.add(v);
    for (const w of graph.get(v) ?? []) {
      if (!graph.has(w)) continue;
      if (!indices.has(w)) {
        strongConnect(w);
        low.set(v, Math.min(low.get(v), low.get(w)));
      } else if (onStack.has(w)) {
        low.set(v, Math.min(low.get(v), indices.get(w)));
      }
    }
    if (low.get(v) === indices.get(v)) {
      const comp = [];
      let w;
      do {
        w = stack.pop();
        onStack.delete(w);
        comp.push(w);
      } while (w !== v);
      if (comp.length > 1) comps.push(comp);
    }
  }

  for (const v of graph.keys()) {
    if (!indices.has(v)) strongConnect(v);
  }

  const rel = (f) => path.relative(repoRoot, f).split(path.sep).join('/');
  const cycles = comps
    .map((comp) => {
      const memberSet = new Set(comp);
      const members = [...comp].sort().map(rel);
      const edges = [];
      for (const v of comp) {
        for (const w of graph.get(v) ?? []) {
          if (!memberSet.has(w)) continue;
          const site = sites.get(`${v}\n${w}`);
          edges.push({ from: rel(v), to: rel(w), spec: site?.spec ?? '', text: site?.text ?? '' });
        }
      }
      edges.sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
      return { members, edges };
    })
    .sort((a, b) => b.members.length - a.members.length || a.members[0].localeCompare(b.members[0]));
  return { fileCount: files.length, cycles };
}

const USAGE = '用法: node electron/scripts/import-cycle-scan.mjs [--watch path/a.ts,path/b.ts] [--baseline]';

/**
 * 解析命令行（纯函数）。--watch 缺参数（末位无参数 / 后面紧跟另一个选项）或清单为空 →
 * { ok:false, code:2, message }（调用方按用法错误处理）；其余参数沿用既有行为——忽略
 * （本脚本此前就不校验未知参数）。
 */
export function parseCliArgs(argv) {
  let watch = null;
  let baseline = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--watch' && watch === null) {
      const raw = argv[i + 1];
      if (raw === undefined || raw.trim() === '') {
        return { ok: false, code: 2, message: '--watch 需要逗号分隔的关注清单参数（收到末位无参数）' };
      }
      if (raw.trim().startsWith('--')) {
        return { ok: false, code: 2, message: `--watch 需要逗号分隔的关注清单参数（收到另一个选项 ${raw.trim()}）` };
      }
      const list = raw.split(',').map((s) => s.trim()).filter((s) => s !== '');
      if (list.length === 0) {
        return { ok: false, code: 2, message: '--watch 的关注清单为空' };
      }
      watch = list;
      i += 1;
    } else if (arg === '--baseline') {
      baseline = true;
    }
  }
  return { ok: true, watch, baseline };
}

/** 按 tests/scripts/import-cycle-lock.test.ts 的 BASELINE_CYCLES 字面量格式打印当前环 */
function formatBaseline(result) {
  // 日期取本地日历日（toISOString 是 UTC——东八区的上午会落到前一天）
  const now = new Date();
  const today = [now.getFullYear(), now.getMonth() + 1, now.getDate()]
    .map((n) => String(n).padStart(2, '0'))
    .join('-');
  const lines = [
    `// 基线（源码口径，--baseline 生成于 ${today}）：` +
      `${result.cycles.length} 个环 ${result.cycles.map((c) => c.members.length).join(' / ')}`,
  ];
  for (const cycle of result.cycles) {
    lines.push('  {');
    lines.push('    members: [');
    for (const m of cycle.members) lines.push(`      '${m}',`);
    lines.push('    ],');
    lines.push('    edges: [');
    for (const e of cycle.edges) lines.push(`      '${e.from} -> ${e.to}',`);
    lines.push('    ],');
    lines.push('  },');
  }
  return lines.join('\n');
}

/** CLI 入口：通用输出 / --watch 门禁（退出码 1）/ --baseline；用法错误退出码 2 */
function main(argv) {
  const parsed = parseCliArgs(argv);
  if (!parsed.ok) {
    console.error(parsed.message);
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  const result = scanImportCycles();
  if (parsed.baseline) {
    console.log(formatBaseline(result));
    return;
  }

  console.log(`files=${result.fileCount} cycles=${result.cycles.length}`);
  console.log(`sizes=${result.cycles.map((c) => c.members.length).join(' / ')}`);
  for (const cycle of result.cycles) {
    console.log(`\n[${cycle.members.length}]`);
    for (const m of cycle.members) console.log(`  ${m}`);
  }

  // 可选关注清单（--watch）：命中环的关注项以退出码 1 结束（脚本化门禁用）
  if (parsed.watch !== null) {
    const inCycles = new Set(result.cycles.flatMap((c) => c.members));
    // 同一匹配表达式只算一次（此前 hit 在打印与判定各算一遍）
    const cycleOf = (w) => [...inCycles].find((c) => c === w || c.endsWith(w) || w.endsWith(c));
    console.log('\nwatch:');
    let bad = 0;
    for (const w of parsed.watch) {
      const hit = cycleOf(w);
      if (hit !== undefined) bad += 1;
      console.log(`  ${w}: ${hit !== undefined ? `IN CYCLE (${hit})` : 'not in any cycle'}`);
    }
    if (bad > 0) process.exitCode = 1;
  }
}

// 只在作为主模块运行时执行 CLI（被测试 import 时不打印、不退出）
const isMainModule =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMainModule) main(process.argv.slice(2));
