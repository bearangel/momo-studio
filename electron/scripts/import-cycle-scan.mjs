// electron/scripts/import-cycle-scan.mjs
//
// electron/src/main 静态值导入环扫描（研发门禁工具，随仓库入库——2026-12-25
// 远端会话步 1 的 Task 13a）。
//
// 口径：
//   - 静态值导入：`import … from './x'`（跳过 `import type` 与「全部具名项带 type」的
//     子句）+ 值 re-export（`export { … } from` / `export * from`，纯类型 re-export 跳过）。
//   - 跳过动态 `import()`（调用期动态 import 是既有的成环豁免手法，不算静态环）。
//   - 非相对说明符（npm 包）不算边；只用 TypeScript AST 解析（不用正则）。
//   - Tarjan 强连通分量，打印规模 > 1 的分量（每个环的全部成员）。
//
// 基线（源码口径，2026-12-27 @ feat/remote-session-parity）：
//   - 4 个环：38 / 8 / 3 / 2 个成员（38 是大环；main 基线是 39——本分支让
//     im/session-naming.ts 掉出了大环）。
//   - 维护**约定**（本脚本只打印现状、不做判定，靠人对照与评审执行）：环的成员只减
//     不增、新增环内边 0 条、新模块不 import electron 运行期依赖（后者另由
//     tests/agent/runtime-child-electron-isolation.test.ts 把守）。
//   - 与 `electron/dist/main` 编译产物口径不是一把尺子：那份口径是编译后的 JS 依赖图
//     （条目含 .js、把调用期动态 import 的编译产物也拉进环），数字与成员都与本脚本的
//     源码口径不同——两份各记各的基线，不要互相代入。
//
// 用法（仓库根）：
//   node electron/scripts/import-cycle-scan.mjs
//   node electron/scripts/import-cycle-scan.mjs --watch path/a.ts,path/b.ts
//     --watch：可选，逗号分隔的相对路径（或仓库根相对路径片段）关注清单——
//     命中任一环时逐条打印 IN CYCLE 并以退出码 1 结束（供脚本化门禁）；
//     不带参数时只打印全部环与成员（通用输出）。--watch 缺参数 / 清单为空
//     按用法错误处理（退出码 2），不再静默空跑退 0。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..');
const SRC = path.resolve(REPO_ROOT, 'electron/src/main');

function walkTs(dir) {
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walkTs(p));
    else if (ent.isFile() && p.endsWith('.ts')) out.push(p);
  }
  return out;
}

const files = walkTs(SRC);
const fileSet = new Set(files.map((f) => path.normalize(f)));

function resolveRelative(fromFile, spec) {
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

/** 返回该文件的静态值导入目标（绝对规范路径） */
function valueEdges(file) {
  const text = fs.readFileSync(file, 'utf8');
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const specs = [];
  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      if (isTypeOnlyImportClause(stmt.importClause)) continue;
      specs.push(stmt.moduleSpecifier.text);
    } else if (
      ts.isExportDeclaration(stmt) &&
      stmt.moduleSpecifier &&
      ts.isStringLiteral(stmt.moduleSpecifier)
    ) {
      if (isTypeOnlyExport(stmt)) continue;
      specs.push(stmt.moduleSpecifier.text);
    }
  }
  const edges = [];
  for (const spec of specs) {
    const resolved = resolveRelative(file, spec);
    if (resolved) edges.push(resolved);
  }
  return [...new Set(edges)];
}

const graph = new Map();
for (const f of files) graph.set(path.normalize(f), valueEdges(f));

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

const rel = (f) => path.relative(REPO_ROOT, f);
comps.sort((a, b) => b.length - a.length || rel(a[0]).localeCompare(rel(b[0])));

console.log(`files=${files.length} cycles=${comps.length}`);
console.log(`sizes=${comps.map((c) => c.length).join(' / ')}`);
for (const comp of comps) {
  console.log(`\n[${comp.length}]`);
  for (const f of [...comp].sort()) console.log(`  ${rel(f)}`);
}

// 可选关注清单（--watch）：命中环的关注项以退出码 1 结束（脚本化门禁用）；
// --watch 是末位参数（后面没有清单值）或清单为空 → 用法错误、退出码 2（不静默空跑）
const watchArgIdx = process.argv.indexOf('--watch');
if (watchArgIdx >= 0) {
  const raw = process.argv[watchArgIdx + 1];
  const usage = '用法: node electron/scripts/import-cycle-scan.mjs [--watch path/a.ts,path/b.ts]';
  if (raw === undefined || raw.trim() === '') {
    console.error('--watch 需要逗号分隔的关注清单参数（收到末位无参数）');
    console.error(usage);
    process.exit(2);
  }
  const watch = raw.split(',').map((s) => s.trim()).filter((s) => s !== '');
  if (watch.length === 0) {
    console.error('--watch 的关注清单为空');
    console.error(usage);
    process.exit(2);
  }
  const inCycles = new Set(comps.flat().map(rel));
  // 同一匹配表达式只算一次（此前 hit 在打印与判定各算一遍）
  const cycleOf = (w) => [...inCycles].find((c) => c === w || c.endsWith(w) || w.endsWith(c));
  console.log('\nwatch:');
  let bad = 0;
  for (const w of watch) {
    const hit = cycleOf(w);
    if (hit !== undefined) bad += 1;
    console.log(`  ${w}: ${hit !== undefined ? `IN CYCLE (${hit})` : 'not in any cycle'}`);
  }
  if (bad > 0) process.exitCode = 1;
}
