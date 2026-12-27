import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

describe('权限核心叶子依赖纪律', () => {
  for (const name of ['types', 'protocol', 'hard-boundaries', 'protected-configs']) {
    it(`${name} 不引用主进程重模块`, () => {
      const source = fs.readFileSync(path.resolve(__dirname, `../../../src/main/sandbox/permissions/${name}.ts`), 'utf8');
      const imports = [...source.matchAll(/(?:from\s*|import\s*\()['"]([^'"]+)['"]/g)].map((m) => m[1] ?? '');
      expect(imports.filter((p) => p === 'electron' || p.includes('/storage/') || p.includes('runtime-'))).toEqual([]);
    });
  }
});
