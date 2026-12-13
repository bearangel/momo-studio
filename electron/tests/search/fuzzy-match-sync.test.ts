// electron/tests/search/fuzzy-match-sync.test.ts
// 镜像同步锁（先例 recurrence-rule-sync.test.ts）：renderer/src/lib/fuzzy-match.ts 是
// electron/src/main/search/fuzzy-match.ts 的整文件复制（仅头注释不同）。两道锁：
// ① 导出键一致且去掉行首 // 注释行后源码逐字相同（缩进注释、行尾注释、JSDoc 都参与比对）——
// 任何单边改动立刻红；② 同一批查询与样本在两侧跑全部公开入口结果全等。
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import * as main from '../../src/main/search/fuzzy-match';
import * as renderer from '../../../renderer/src/lib/fuzzy-match';

const stripComments = (rel: string): string =>
  fs
    .readFileSync(path.resolve(__dirname, rel), 'utf8')
    .split('\n')
    .filter((l) => !l.startsWith('//'))
    .join('\n')
    .trim();

describe('fuzzy-match 镜像同步（electron ↔ renderer）', () => {
  it('导出名单一致，去掉行首 // 注释行后源码逐字相同', () => {
    expect(Object.keys(renderer).sort()).toEqual(Object.keys(main).sort());
    expect(stripComments('../../../renderer/src/lib/fuzzy-match.ts')).toBe(
      stripComments('../../src/main/search/fuzzy-match.ts'),
    );
  });

  it('同一批查询与样本在两侧跑全部公开函数结果全等', () => {
    const rawTexts = [
      '',
      '   ',
      '　',
      '（ERP）采购、审批—二期',
      'Backend\\ERP-Order\\OrderService.java',
      '开发　订单',
    ];
    for (const raw of rawTexts) {
      expect(renderer.normalizeSearchText(raw)).toBe(main.normalizeSearchText(raw));
      expect(renderer.normalizeSearchPath(raw)).toBe(main.normalizeSearchPath(raw));
      expect(renderer.tokenizeQuery(renderer.normalizeSearchText(raw))).toEqual(
        main.tokenizeQuery(main.normalizeSearchText(raw)),
      );
    }

    const tokenSamples: Array<[string, string, main.MatchMode, string | undefined]> = [
      ['order', 'order', 'fuzzy', 'order'],
      ['order', 'orderservice', 'fuzzy', 'OrderService'],
      ['ordsvc', 'orderservice.java', 'fuzzy', 'OrderService.java'],
      ['订审', '采购订单与多级审批流程', 'substring', undefined],
      ['订审', '采购订单与多级审批流程', 'fuzzy', undefined],
    ];
    for (const [tok, norm, mode, orig] of tokenSamples) {
      expect(renderer.scoreTokenMatch(tok, norm, mode, orig)).toBe(
        main.scoreTokenMatch(tok, norm, mode, orig),
      );
    }

    const records = [
      { id: 'T-12', title: '采购订单列表页开发', description: '含审批流与金额校验' },
      { id: 'T-13', title: '订单', description: '主表结构' },
      { id: 'T-14', title: '财务对账', description: '无关描述' },
    ];
    const getFields = (r: (typeof records)[number]): readonly main.SearchField[] => [
      { text: r.id, weight: 3, mode: 'fuzzy' },
      { text: r.title, weight: 2, mode: 'fuzzy' },
      { text: r.description, weight: 1, mode: 'substring' },
    ];
    const recordQueries = ['', '　', '订单开发', '开发 订单', 'T-12 审批', '订审', '金额 校验'];
    for (const q of recordQueries) {
      for (const r of records) {
        expect(renderer.scoreRecordMatch(q, getFields(r))).toBe(
          main.scoreRecordMatch(q, getFields(r)),
        );
      }
      expect(renderer.fuzzyFilterRecords(records, q, getFields, { limit: 2 })).toEqual(
        main.fuzzyFilterRecords(records, q, getFields, { limit: 2 }),
      );
    }

    const makeCandidate = (
      p: string,
      isDirectory: boolean,
      normFn: (s: string) => string,
    ): main.PathCandidate => {
      const lowerPath = normFn(p);
      const lastSlash = lowerPath.lastIndexOf('/');
      const baseStart = lastSlash === -1 ? 0 : lastSlash + 1;
      let depth = 0;
      for (let i = 0; i < lowerPath.length; i++) {
        if (lowerPath.charCodeAt(i) === 0x2f) depth++;
      }
      return { path: p, lowerPath, baseStart, depth, isDirectory };
    };
    const pathDefs: Array<[string, boolean]> = [
      ['docs', true],
      ['docs/order.md', false],
      ['backend/docs/order-api.md', false],
      ['backend/erp-order', true],
      ['backend/erp-order/OrderService.java', false],
      ['需求文档/ERP 二期', true],
      ['需求文档/ERP 二期/采购审批.md', false],
    ];
    const mainPaths = pathDefs.map(([p, d]) => makeCandidate(p, d, main.normalizeSearchPath));
    const rendererPaths = pathDefs.map(([p, d]) =>
      makeCandidate(p, d, renderer.normalizeSearchPath),
    );
    const pathQueries: Array<{ q: string; opts?: { limit?: number; dirPrefix?: string } }> = [
      { q: '' },
      { q: '　' },
      { q: '/' },
      { q: 'docs/order' },
      { q: 'be/ordsvc' },
      { q: '需求文档/ERP 二期/' },
      { q: '采购 审批', opts: { dirPrefix: '需求文档/ERP 二期' } },
      { q: 'order', opts: { limit: 2 } },
    ];
    for (const { q, opts } of pathQueries) {
      for (let i = 0; i < mainPaths.length; i++) {
        expect(renderer.scorePathMatch(q, rendererPaths[i]!, opts)).toBe(
          main.scorePathMatch(q, mainPaths[i]!, opts),
        );
      }
      expect(renderer.fuzzyFilterPaths(rendererPaths, q, opts)).toEqual(
        main.fuzzyFilterPaths(mainPaths, q, opts),
      );
    }
  });
});
