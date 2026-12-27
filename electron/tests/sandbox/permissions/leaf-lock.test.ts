import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

function forbiddenImports(source: string): string[] {
  const file = ts.createSourceFile('leaf.ts', source, ts.ScriptTarget.Latest, true);
  const imports: string[] = [];
  const visit = (node: ts.Node): void => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) imports.push(node.moduleSpecifier.text);
    if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
      const first = node.arguments[0];
      imports.push(first && ts.isStringLiteral(first) ? first.text : '<dynamic>');
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return imports.filter((p) => p === '<dynamic>' || p === 'electron' || p.startsWith('electron/') || /^(?:node:sqlite|better-sqlite3|sqlite3)(?:\/|$)/.test(p) || /(?:^|\/)(?:storage|db)(?:\/|$|\.)/.test(p) || /(?:^|\/)runtime(?:-|\/|$|\.)/.test(p));
}
describe('权限核心叶子依赖纪律', () => {
  it('拒绝副作用导入、require、动态导入与重导出等违规样本', () => {
    for (const sample of ["import 'electron';", "const db = require('../storage/db');", "import('../storage');", "export * from '../runtime-manager';", "export { x } from './db';", "import x from 'electron/main';", "require(name);", "export * from '../../storage/db';", "import 'better-sqlite3';", "import './runtime';"]) {
      expect(forbiddenImports(sample), sample).not.toEqual([]);
    }
    expect(forbiddenImports("import type { X } from './types'; import fs from 'node:fs';")).toEqual([]);
  });
  for (const name of ['types', 'protocol', 'hard-boundaries', 'protected-configs', 'canonical-path', 'denial-classifier']) {
    it(`${name} 不引用主进程重模块`, () => {
      const source = fs.readFileSync(path.resolve(__dirname, `../../../src/main/sandbox/permissions/${name}.ts`), 'utf8');
      expect(forbiddenImports(source)).toEqual([]);
    });
  }
});
