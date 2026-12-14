// electron/tests/search/fuzzy-match.test.ts
//
// 共享模糊与跳词匹配引擎单测（spec §4.1、附录 A R4、§6 性能基线）：
// 覆盖归一化（含全角空格 / 标点 / 反斜杠）、跳字子序列、空格多词无序与跨字段、
// fuzzy vs substring 模式区分、打分严格单调序、路径专项与 R4 前缀/尾斜杠/孤立 `/`
// 边界、全量打分再截取（totalMatched 精确）、以及 10 万条多仓 ERP 路径性能基线。
import { describe, it, expect } from 'vitest';
import {
  normalizeSearchText,
  normalizeSearchPath,
  tokenizeQuery,
  scoreTokenMatch,
  scoreRecordMatch,
  scorePathMatch,
  fuzzyFilterRecords,
  fuzzyFilterPaths,
  type PathCandidate,
  type SearchField,
} from '../../src/main/search/fuzzy-match';

/** 构造标准 PathCandidate（与 WorkspaceFileIndex 索引条目同口径） */
function makePath(path: string, isDirectory = false): PathCandidate {
  const lowerPath = normalizeSearchPath(path);
  const lastSlash = lowerPath.lastIndexOf('/');
  const baseStart = lastSlash === -1 ? 0 : lastSlash + 1;
  let depth = 0;
  for (let i = 0; i < lowerPath.length; i++) {
    if (lowerPath.charCodeAt(i) === 0x2f) depth++;
  }
  return { path, lowerPath, baseStart, depth, isDirectory };
}

describe('search/fuzzy-match', () => {
  describe('文本与路径归一化（normalizeSearchText / normalizeSearchPath / tokenizeQuery）', () => {
    it('统一大小写、全角 ASCII、全角空格与中文等效标点', () => {
      expect(normalizeSearchText('OrderService')).toBe('orderservice');
      expect(normalizeSearchText('（ERP）')).toBe('(erp)');
      expect(normalizeSearchText('ＡＢＣ１２３－／，')).toBe('abc123-/,');
      // 全角空格 U+3000 转为半角空格
      expect(normalizeSearchText('订单　审批')).toBe('订单 审批');
      expect(normalizeSearchText('　')).toBe(' ');
      // 中文顿号与破折号归一
      expect(normalizeSearchText('采购、审批—二期–终版')).toBe('采购,审批-二期-终版');
      // normalizeSearchText 保留反斜杠
      expect(normalizeSearchText('backend\\order')).toBe('backend\\order');
      expect(normalizeSearchText('')).toBe('');
    });

    it('normalizeSearchPath 将半角/全角反斜杠统一为正斜杠', () => {
      expect(normalizeSearchPath('Backend\\ERP-Order\\OrderService.java')).toBe(
        'backend/erp-order/orderservice.java',
      );
      expect(normalizeSearchPath('需求文档＼（ERP）二期')).toBe('需求文档/(erp)二期');
      expect(normalizeSearchPath('')).toBe('');
    });

    it('tokenizeQuery 按空白与全角空格切词且空输入返回空数组', () => {
      expect(tokenizeQuery('')).toEqual([]);
      expect(tokenizeQuery('   \t\n  ')).toEqual([]);
      expect(tokenizeQuery('　　')).toEqual([]);
      expect(tokenizeQuery('  订单　开发   审批 ')).toEqual(['订单', '开发', '审批']);
    });

    it('tokenizeQuery 与设计定义 split(/\\s+/) 在 ECMAScript 空白全集上逐一等价（零宽空格不算空白）', () => {
      const samples = [
        '订单\u2003开发\u2028审批\uFEFF',
        'a\u1680b\u205Fc\u202fd\ue000',
        'a\u2000b\u200ac\u200bd',
        'x\u00a0y\u3000z',
        'a\u200bb',
        '\t\n\r\v\f a \u2029 b ',
        'a\u180eb',
      ];
      for (const raw of samples) {
        const oracle = raw.split(/\s+/).filter(Boolean);
        expect(tokenizeQuery(normalizeSearchText(raw))).toEqual(oracle);
        // 多词查询层面：这些空白同样被当作词元分隔符（AND 无序）
        const fields: SearchField[] = [{ text: '订单开发审批', weight: 1, mode: 'fuzzy' }];
        expect(scoreRecordMatch('订单\u2003审批', fields)).toBe(scoreRecordMatch('订单 审批', fields));
        expect(scoreRecordMatch('订单\u200b审批', fields)).toBeNull();
      }
    });
  });

  describe('跳字子序列匹配', () => {
    it('中文跳字、英文驼峰跳字与路径段缩写均能命中', () => {
      const zhText = '采购订单列表页开发';
      const zhScore = scoreTokenMatch('订单开发', normalizeSearchText(zhText), 'fuzzy', zhText);
      expect(zhScore).not.toBeNull();
      expect(zhScore!).toBeGreaterThan(0);

      const javaText = 'OrderService.java';
      const javaScore = scoreTokenMatch('ordsvc', normalizeSearchText(javaText), 'fuzzy', javaText);
      expect(javaScore).not.toBeNull();
      expect(javaScore!).toBeGreaterThan(0);

      const erpPath = makePath('backend/erp-order/OrderService.java');
      expect(scorePathMatch('be/ord', erpPath)).not.toBeNull();
      expect(scorePathMatch('be/ordsvc', erpPath)).not.toBeNull();
      expect(scorePathMatch('be\\ord', erpPath)).not.toBeNull();
    });

    it('乱序单 token、超长词元与空文本安全返回 null', () => {
      // 单个无空格 token 必须保持有序
      expect(scoreTokenMatch('开发订单', '采购订单列表页开发', 'fuzzy')).toBeNull();
      // 词元长于目标串 O(1) 剪枝
      expect(scoreTokenMatch('abcdefgh', 'abc', 'fuzzy')).toBeNull();
      expect(scoreTokenMatch('a', '', 'fuzzy')).toBeNull();
      expect(scoreRecordMatch('order', [])).toBeNull();
      expect(scoreRecordMatch('order', [{ text: '', weight: 1, mode: 'fuzzy' }])).toBeNull();
    });

    it('scoreTokenMatch 对未归一化入参幂等归一（大小写 / 全角），结果与预归一化入参一致', () => {
      const expected = scoreTokenMatch('order', 'order-service', 'fuzzy', 'Order-Service')!;
      expect(expected).toBeGreaterThan(800);
      expect(scoreTokenMatch('Order', 'order-service', 'fuzzy')).toBe(expected);
      expect(scoreTokenMatch('ＯRDER', 'order-service', 'fuzzy')).toBe(expected);
      expect(scoreTokenMatch('order', 'Order-Service', 'fuzzy', 'Order-Service')).toBe(expected);
      // 归一化后长度不变，驼峰边界仍可识别
      expect(scoreTokenMatch('order', 'myOrderService', 'fuzzy', 'myOrderService')).toBe(
        scoreTokenMatch('order', 'myorderservice', 'fuzzy', 'myOrderService'),
      );
    });
  });

  describe('空格多词无序与跨字段匹配', () => {
    it('多词无序等价命中且全角空格等价切词', () => {
      const fields: SearchField[] = [
        { text: '采购订单列表页开发', weight: 2, mode: 'fuzzy' },
      ];
      const s1 = scoreRecordMatch('开发 订单', fields);
      const s2 = scoreRecordMatch('订单 开发', fields);
      const s3 = scoreRecordMatch('开发　订单', fields);
      expect(s1).not.toBeNull();
      expect(s2).not.toBeNull();
      expect(s3).not.toBeNull();
      expect(s1).toBe(s2);
      expect(s1).toBe(s3);
    });

    it('跨字段多词（T-12 中 id、审批 中 title）命中，缺任一词淘汰', () => {
      const fields: SearchField[] = [
        { text: 'T-12', weight: 3, mode: 'fuzzy' },
        { text: '采购订单审批流程优化', weight: 2, mode: 'fuzzy' },
      ];
      expect(scoreRecordMatch('T-12 审批', fields)).not.toBeNull();
      expect(scoreRecordMatch('审批 t-12', fields)).not.toBeNull();
      expect(scoreRecordMatch('T-12 不存在', fields)).toBeNull();

      // 高权重字段命中高于低权重字段命中（id weight=3 > title weight=2 > description weight=1）
      const hitId = scoreRecordMatch('t-12', [
        { text: 'T-12', weight: 3, mode: 'fuzzy' },
        { text: '其他标题', weight: 2, mode: 'fuzzy' },
        { text: '其他正文', weight: 1, mode: 'substring' },
      ])!;
      const hitTitle = scoreRecordMatch('t-12', [
        { text: 'T-99', weight: 3, mode: 'fuzzy' },
        { text: 'T-12', weight: 2, mode: 'fuzzy' },
        { text: '其他正文', weight: 1, mode: 'substring' },
      ])!;
      const hitDesc = scoreRecordMatch('t-12', [
        { text: 'T-99', weight: 3, mode: 'fuzzy' },
        { text: '其他标题', weight: 2, mode: 'fuzzy' },
        { text: 'T-12', weight: 1, mode: 'substring' },
      ])!;
      expect(hitId).toBeGreaterThan(hitTitle);
      expect(hitTitle).toBeGreaterThan(hitDesc);
    });

    it('空查询与纯空白（含全角空格）视为全部命中', () => {
      const fields: SearchField[] = [{ text: '任意文本', weight: 1, mode: 'fuzzy' }];
      expect(scoreRecordMatch('', fields)).toBe(0);
      expect(scoreRecordMatch('   ', fields)).toBe(0);
      expect(scoreRecordMatch('　', fields)).toBe(0);
    });
  });

  describe('字段模式区分（fuzzy vs substring）', () => {
    const longDesc =
      '本需求涵盖采购订单创建后的状态流转说明，在财务复核通过后进入多级审批节点并回写台账。';

    it('substring 模式下多词连续子串命中，但跳字不误报长正文', () => {
      const descOnly: SearchField[] = [{ text: longDesc, weight: 1, mode: 'substring' }];
      expect(scoreRecordMatch('订单 审批', descOnly)).not.toBeNull();
      expect(scoreRecordMatch('审批 订单', descOnly)).not.toBeNull();
      // 跳字「订审」在 substring 模式下不得误报长正文
      expect(scoreRecordMatch('订审', descOnly)).toBeNull();
      expect(scoreTokenMatch('订审', normalizeSearchText(longDesc), 'substring')).toBeNull();
      // 同样的跳字在 fuzzy 模式下可以命中
      expect(scoreTokenMatch('订审', normalizeSearchText(longDesc), 'fuzzy')).not.toBeNull();
    });
  });

  describe('相关性打分严格序关系与路径专项打分（含 R4）', () => {
    it('单词元档位严格满足：精确 > 前缀 > 边界连续子串 > 普通连续子串 > 紧密跳字 > 松散跳字', () => {
      const token = 'order';
      const exact = scoreTokenMatch(token, 'order', 'fuzzy', 'order')!;
      const prefix = scoreTokenMatch(token, 'order-service', 'fuzzy', 'order-service')!;
      const sepBoundary = scoreTokenMatch(token, 'erp-order-api', 'fuzzy', 'erp-order-api')!;
      const camelBoundary = scoreTokenMatch(token, 'myorderservice', 'fuzzy', 'myOrderService')!;
      const ordinaryEarly = scoreTokenMatch(token, 'borderline', 'fuzzy', 'borderline')!;
      const ordinaryLate = scoreTokenMatch(token, 'xxxxborderline', 'fuzzy', 'xxxxborderline')!;
      const tightFuzzy = scoreTokenMatch(token, 'o_r_der', 'fuzzy', 'o_r_der')!;
      const looseFuzzy = scoreTokenMatch(
        token,
        'oxxxrxxxdxxxexxxr',
        'fuzzy',
        'oxxxrxxxdxxxexxxr',
      )!;

      expect(exact).toBeGreaterThan(prefix);
      expect(prefix).toBeGreaterThan(sepBoundary);
      expect(prefix).toBeGreaterThan(camelBoundary);
      expect(sepBoundary).toBeGreaterThan(ordinaryEarly);
      expect(camelBoundary).toBeGreaterThan(ordinaryEarly);
      expect(ordinaryEarly).toBeGreaterThan(ordinaryLate);
      expect(ordinaryLate).toBeGreaterThan(tightFuzzy);
      expect(tightFuzzy).toBeGreaterThan(looseFuzzy);
      expect(looseFuzzy).toBeGreaterThan(0);

      // 多处出现时优先取词边界出现（xorder-order 命中第 2 处 `-order` 边界，高于仅普通子串）
      const multiBoundary = scoreTokenMatch('order', 'xorder-order', 'fuzzy', 'xorder-order')!;
      const onlyOrdinary = scoreTokenMatch('order', 'xorder-plain', 'fuzzy', 'xorder-plain')!;
      expect(multiBoundary).toBeGreaterThan(onlyOrdinary);

      // 缩写转驼峰词边界（ERPOrder 的 O 为边界）高于纯小写普通子串
      const acronymBoundary = scoreTokenMatch('order', 'erporder', 'fuzzy', 'ERPOrder')!;
      const plainSub = scoreTokenMatch('order', 'erporder', 'fuzzy', 'erporder')!;
      expect(acronymBoundary).toBeGreaterThan(plainSub);

      // 闭括号 `)` / `]` 后的词边界（含全角 `（ERP）OrderService` 归一为 `(erp)orderservice`）
      const afterFullwidthParen = scoreTokenMatch(
        'order',
        normalizeSearchText('（ERP）OrderService'),
        'fuzzy',
        '（ERP）OrderService',
      )!;
      const ordinarySamePos = scoreTokenMatch(
        'order',
        'xerporderservice',
        'fuzzy',
        'xerporderservice',
      )!;
      expect(afterFullwidthParen).toBeGreaterThan(ordinarySamePos);

      const afterCloseBracket = scoreTokenMatch('order', '[erp]order', 'fuzzy', '[ERP]order')!;
      const ordinaryBracketPos = scoreTokenMatch('order', 'xerporder', 'fuzzy', 'xerporder')!;
      expect(afterCloseBracket).toBeGreaterThan(ordinaryBracketPos);
    });

    it('中文跳字中紧密跨度得分高于松散跨度', () => {
      const tight = scoreTokenMatch('订单开发', '采购订单列表页开发', 'fuzzy')!;
      const loose = scoreTokenMatch(
        '订单开发',
        '采购订xx单xx需求评审与后端接口开xx发',
        'fuzzy',
      )!;
      expect(tight).toBeGreaterThan(loose);
      expect(loose).toBeGreaterThan(0);
    });

    it('路径打分：basename 命中高于纯路径命中，同级 basename 目录优先于文件', () => {
      const candidates = [
        makePath('backend/order/utils/DateHelper.java'),
        makePath('backend/erp-order/OrderService.java'),
        makePath('backend/order', true),
      ];
      const res = fuzzyFilterPaths(candidates, 'order');
      expect(res.items.map((i) => i.path)).toEqual([
        'backend/order',
        'backend/erp-order/OrderService.java',
        'backend/order/utils/DateHelper.java',
      ]);

      // 与既有 workspace-fs-search.test.ts:106 契约一致：同级目录 adir 优先于文件 a.ts，二者均优先于纯路径 za/bx.ts
      const tieCases = [
        makePath('a.ts'),
        makePath('za/bx.ts'),
        makePath('adir', true),
        makePath('adir/keep.txt'),
      ];
      const tieRes = fuzzyFilterPaths(tieCases, 'a');
      const tiePaths = tieRes.items.map((i) => i.path);
      expect(tiePaths.indexOf('adir')).toBeLessThan(tiePaths.indexOf('a.ts'));
      expect(tiePaths.indexOf('a.ts')).toBeLessThan(tiePaths.indexOf('za/bx.ts'));
      expect(tiePaths.indexOf('adir')).toBeLessThan(tiePaths.indexOf('za/bx.ts'));
    });

    it('R4：自由输入 docs/order 时 docs/order.md 排在 backend/docs/order-api.md 之前且后者不被隐藏', () => {
      const candidates = [
        makePath('backend/docs/order-api.md'),
        makePath('docs', true),
        makePath('docs/order.md'),
        makePath('backend/docs/sub/order-flow.md'),
      ];
      const res = fuzzyFilterPaths(candidates, 'docs/order');
      const paths = res.items.map((i) => i.path);
      expect(paths).toContain('docs/order.md');
      expect(paths).toContain('backend/docs/order-api.md');
      expect(paths.indexOf('docs/order.md')).toBeLessThan(
        paths.indexOf('backend/docs/order-api.md'),
      );
      expect(paths).not.toContain('docs');
    });
  });

  describe('显式 dirPrefix、尾 `/` 前缀与孤立 `/` 边界（R4 + Review Focus #1）', () => {
    const tree = [
      makePath('backend', true),
      makePath('backend/erp-order', true),
      makePath('backend/erp-order/采购审批单.md'),
      makePath('backend/erp-order/sub', true),
      makePath('backend/erp-order/sub/审批采购记录.ts'),
      makePath('backend/erp-order/foo.ts'),
      makePath('backend/erp-order-v2', true),
      makePath('backend/erp-order-v2/采购审批单.md'),
      makePath('shell', true),
      makePath('shell/dev-build.sh'),
      makePath('shell/sub', true),
      makePath('shell/sub/deploy.sh'),
      makePath('需求文档', true),
      makePath('需求文档/ERP 二期', true),
      makePath('需求文档/ERP 二期/采购审批方案.md'),
      makePath('需求文档/ERP 二期/子目录', true),
      makePath('需求文档/ERP 二期/子目录/接口.md'),
    ];

    it('传入显式 dirPrefix 时排除目录自身与同名兄弟，并对剩余路径做多词匹配', () => {
      const res = fuzzyFilterPaths(tree, '采购 审批', { dirPrefix: 'backend/erp-order' });
      const paths = res.items.map((i) => i.path);
      expect(paths).toContain('backend/erp-order/采购审批单.md');
      expect(paths).toContain('backend/erp-order/sub/审批采购记录.ts');
      expect(paths).not.toContain('backend/erp-order');
      expect(paths).not.toContain('backend/erp-order-v2/采购审批单.md');
      expect(res.totalMatched).toBe(2);

      // 相对路径匹配：前缀自身中的 erp 不应误匹配到 backend/erp-order/foo.ts
      const relOnly = fuzzyFilterPaths(tree, 'erp', { dirPrefix: 'backend/erp-order' });
      expect(relOnly.items).toEqual([]);
      expect(relOnly.totalMatched).toBe(0);

      // 含空格中文目录 dirPrefix + 空查询：返回该目录后代、排除自身，浅层目录优先
      const zhDir = fuzzyFilterPaths(tree, '', { dirPrefix: '需求文档/ERP 二期' });
      expect(zhDir.items.map((i) => i.path)).toEqual([
        '需求文档/ERP 二期/子目录',
        '需求文档/ERP 二期/采购审批方案.md',
        '需求文档/ERP 二期/子目录/接口.md',
      ]);

      // dirPrefix 内继续输入相对路径带 `/` 或子目录尾 `/`
      const relSlash = fuzzyFilterPaths(tree, 'sub/审批', { dirPrefix: 'backend/erp-order' });
      expect(relSlash.items.map((i) => i.path)).toEqual([
        'backend/erp-order/sub/审批采购记录.ts',
      ]);
      const nestedTrailSlash = fuzzyFilterPaths(tree, 'erp-order/', { dirPrefix: 'backend' });
      expect(nestedTrailSlash.items.map((i) => i.path)).toContain(
        'backend/erp-order/采购审批单.md',
      );
      expect(nestedTrailSlash.items.map((i) => i.path)).not.toContain('backend/erp-order');
    });

    it('未传 dirPrefix 但查询以 `/`（或 `\\`）结尾时，按整段目录前缀仅返回后代（兼容含空格目录）', () => {
      const shellRes = fuzzyFilterPaths(tree, 'shell/');
      expect(shellRes.items.map((i) => i.path)).toEqual([
        'shell/sub',
        'shell/dev-build.sh',
        'shell/sub/deploy.sh',
      ]);
      expect(shellRes.totalMatched).toBe(3);

      // 反斜杠尾分隔等价
      const winShellRes = fuzzyFilterPaths(tree, 'shell\\');
      expect(winShellRes.items.map((i) => i.path)).toEqual(shellRes.items.map((i) => i.path));

      // 含空格目录名在空格拆分前识别尾 `/`
      const zhSlashRes = fuzzyFilterPaths(tree, '需求文档/ERP 二期/');
      expect(zhSlashRes.items.map((i) => i.path)).toEqual([
        '需求文档/ERP 二期/子目录',
        '需求文档/ERP 二期/采购审批方案.md',
        '需求文档/ERP 二期/子目录/接口.md',
      ]);
      expect(zhSlashRes.totalMatched).toBe(3);
    });

    it('孤立 `/`、`///`、`\\` 与带空白的 ` / ` 安全返回空不抛错、不匹配根条目', () => {
      for (const bad of ['/', '///', ' / ', '\\', '　/　']) {
        expect(scorePathMatch(bad, makePath('README.md'))).toBeNull();
        expect(scorePathMatch(bad, makePath('shell', true))).toBeNull();
        expect(fuzzyFilterPaths(tree, bad)).toEqual({ items: [], totalMatched: 0 });
      }
      // dirPrefix 仅为 `/` 时同样安全返回空
      expect(fuzzyFilterPaths(tree, 'a', { dirPrefix: '/' })).toEqual({
        items: [],
        totalMatched: 0,
      });
    });

    it('空查询与全角空格查询按 depth ASC → isDirectory DESC → 自然序 返回全量', () => {
      const simple = [
        makePath('z.ts'),
        makePath('a/deep/file.ts'),
        makePath('b', true),
        makePath('a', true),
        makePath('a.ts'),
        makePath('a/item10.ts'),
        makePath('a/item2.ts'),
      ];
      const res = fuzzyFilterPaths(simple, '　');
      expect(res.totalMatched).toBe(simple.length);
      expect(res.items.map((i) => i.path)).toEqual([
        'a',
        'b',
        'a.ts',
        'z.ts',
        'a/item2.ts',
        'a/item10.ts',
        'a/deep/file.ts',
      ]);
    });
  });

  describe('全量打分再截取（totalMatched 与 Top-K 精确性）', () => {
    it('fuzzyFilterRecords：100 条匹配取 limit=10 时精确匹配项排第 1 且 totalMatched===100', () => {
      const records: Array<{ id: number; title: string }> = [];
      for (let i = 0; i < 99; i++) {
        records.push({ id: i, title: `模块${String(i).padStart(2, '0')}的采购订单管理页面` });
      }
      // 将精确匹配放在最后一条，验证绝不在扫描阶段早停
      records.push({ id: 99, title: '订单' });
      // 掺入 20 条不匹配项
      for (let i = 100; i < 120; i++) {
        records.push({ id: i, title: `无关条目-${i}` });
      }

      const res = fuzzyFilterRecords(
        records,
        '订单',
        (r) => [{ text: r.title, weight: 1, mode: 'fuzzy' }],
        { limit: 10 },
      );
      expect(res.totalMatched).toBe(100);
      expect(res.items).toHaveLength(10);
      expect(res.items[0]?.id).toBe(99);
    });

    it('fuzzyFilterRecords：空查询保留原序、tieBreak 生效、limit=0 精确计数', () => {
      const records = [
        { id: 'c', title: 'alpha', ts: 100 },
        { id: 'a', title: 'alpha', ts: 300 },
        { id: 'b', title: 'alpha', ts: 200 },
      ];
      const empty = fuzzyFilterRecords(
        records,
        '　',
        (r) => [{ text: r.title, weight: 1, mode: 'fuzzy' }],
        { limit: 2 },
      );
      expect(empty.totalMatched).toBe(3);
      expect(empty.items.map((r) => r.id)).toEqual(['c', 'a']);

      const tied = fuzzyFilterRecords(
        records,
        'alpha',
        (r) => [{ text: r.title, weight: 1, mode: 'fuzzy' }],
        { tieBreak: (a, b) => b.ts - a.ts },
      );
      expect(tied.items.map((r) => r.id)).toEqual(['a', 'b', 'c']);

      const zeroLimit = fuzzyFilterRecords(
        records,
        'alpha',
        (r) => [{ text: r.title, weight: 1, mode: 'fuzzy' }],
        { limit: 0 },
      );
      expect(zeroLimit).toEqual({ items: [], totalMatched: 3 });
    });

    it('fuzzyFilterRecords：空查询提供 tieBreak 时同样按 tieBreak 排序（全部同分平手）', () => {
      const records = [
        { id: 'c', title: 'alpha', ts: 100 },
        { id: 'd', title: 'alpha', ts: 100 },
        { id: 'a', title: 'alpha', ts: 300 },
        { id: 'b', title: 'alpha', ts: 200 },
      ];
      const tieBreak = (a: (typeof records)[number], b: (typeof records)[number]) => b.ts - a.ts;
      const res = fuzzyFilterRecords(
        records,
        '   ',
        (r) => [{ text: r.title, weight: 1, mode: 'fuzzy' }],
        { limit: 3, tieBreak },
      );
      // ts 降序；ts 相同（c / d）保持原序
      expect(res.items.map((r) => r.id)).toEqual(['a', 'b', 'c']);
      expect(res.totalMatched).toBe(4);
    });

    it('fuzzyFilterPaths：大量匹配走 Top-K 截取时最优项排第 1 且 totalMatched 精确', () => {
      const items: PathCandidate[] = [];
      for (let i = 0; i < 120; i++) {
        items.push(makePath(`backend/module-${i}/sub/record-order-${i}.ts`));
      }
      // 最优精确项放在数组末尾
      items.push(makePath('order', true));

      const res = fuzzyFilterPaths(items, 'order', { limit: 10 });
      expect(res.totalMatched).toBe(121);
      expect(res.items).toHaveLength(10);
      expect(res.items[0]?.path).toBe('order');
    });

    it('有界 Top-K 堆路径与全量排序截取结果逐项全等（含平手与空查询）', () => {
      // 1) fuzzyFilterRecords（200 条 > limit*4=40，走有界堆）vs 无 limit 全排切片
      const records = Array.from({ length: 200 }, (_, i) => ({
        id: i,
        // 故意制造同分平手与末尾高分
        title: i % 17 === 0 ? 'order' : i % 5 === 0 ? 'order-item' : `pre-order-${i % 7}`,
        priority: (i * 37) % 19,
      }));
      const getFields = (r: (typeof records)[number]): SearchField[] => [
        { text: r.title, weight: 1, mode: 'fuzzy' },
      ];
      const tieBreak = (a: (typeof records)[number], b: (typeof records)[number]) =>
        b.priority - a.priority;

      const recFull = fuzzyFilterRecords(records, 'order', getFields, { tieBreak });
      const recTop = fuzzyFilterRecords(records, 'order', getFields, { limit: 10, tieBreak });
      expect(recTop.totalMatched).toBe(recFull.totalMatched);
      expect(recTop.items).toEqual(recFull.items.slice(0, 10));

      // 2) fuzzyFilterPaths 评分查询（走有界堆）vs 无 limit 全排切片
      const paths: PathCandidate[] = Array.from({ length: 200 }, (_, i) => {
        const isDir = i % 9 === 0;
        const p =
          i % 23 === 0
            ? `dir-${i % 4}/order`
            : i % 7 === 0
              ? `m${i % 3}/order-${i}.ts`
              : `backend/pkg-${i % 5}/sub/order-item-${i}.ts`;
        return makePath(p, isDir);
      });
      const pathFull = fuzzyFilterPaths(paths, 'order');
      const pathTop = fuzzyFilterPaths(paths, 'order', { limit: 10 });
      expect(pathTop.totalMatched).toBe(pathFull.totalMatched);
      expect(pathTop.items).toEqual(pathFull.items.slice(0, 10));

      // 3) fuzzyFilterPaths 空查询（走有界堆）vs 无 limit 全排切片
      const emptyFull = fuzzyFilterPaths(paths, '');
      const emptyTop = fuzzyFilterPaths(paths, '', { limit: 10 });
      expect(emptyTop.totalMatched).toBe(emptyFull.totalMatched);
      expect(emptyTop.items).toEqual(emptyFull.items.slice(0, 10));
    });
  });

  describe('性能基线锁（100,000 条多仓 ERP 路径）', () => {
    it('100,000 条模拟多仓 ERP 路径连续 5 次执行典型查询中位耗时达标', () => {
      const repos = ['frontend', 'backend', 'docs', 'shared-libs', '需求文档'];
      const modules = [
        'erp-inventory',
        'erp-finance',
        'erp-procurement',
        'erp-hr',
        'erp-crm',
        'erp-warehouse',
        'erp-billing',
        'erp-report',
        'erp-auth',
        'erp-gateway',
      ];
      const subdirs = ['src/controllers', 'src/services', 'src/repositories', 'src/dto', 'tests'];
      const entities = [
        'Inventory',
        'Finance',
        'Procurement',
        'Warehouse',
        'Billing',
        'Invoice',
        'Supplier',
        'Shipment',
        'Contract',
        'Payment',
      ];
      const suffixes = ['Service', 'Repository', 'Model', 'Dto', 'View', 'Helper', 'Validator'];
      const items: PathCandidate[] = new Array<PathCandidate>(100_000);

      for (let i = 0; i < 99_995; i++) {
        const repo = repos[i % repos.length]!;
        const mod = modules[(i >>> 3) % modules.length]!;
        const sub = subdirs[(i >>> 7) % subdirs.length]!;
        const entity = entities[(i >>> 2) % entities.length]!;
        const suffix = suffixes[(i >>> 5) % suffixes.length]!;
        const p = `${repo}/${mod}/${sub}/${entity}${i}${suffix}.ts`;
        items[i] = makePath(p, false);
      }
      // 在末尾插入真实目标路径
      items[99_995] = makePath('backend/erp-order/OrderService.java', false);
      items[99_996] = makePath('backend/erp-order/OrderServiceTest.java', false);
      items[99_997] = makePath('backend/erp-order', true);
      items[99_998] = makePath('需求文档/ERP 二期/采购审批流程.md', false);
      items[99_999] = makePath('frontend/erp-order/OrderControllerView.tsx', false);

      const measure5 = (query: string) => {
        // 预热一次使 V8 JIT 稳定
        let lastRes = fuzzyFilterPaths(items, query, { limit: 200 });
        const durations: number[] = [];
        for (let run = 0; run < 5; run++) {
          const t0 = performance.now();
          lastRes = fuzzyFilterPaths(items, query, { limit: 200 });
          durations.push(performance.now() - t0);
        }
        const sorted = [...durations].sort((a, b) => a - b);
        const medianMs = sorted[Math.floor(sorted.length / 2)]!;
        return { durations, medianMs, lastRes };
      };

      const beOrd = measure5('be/ordsvc');
      const zhSkip = measure5('采购审批');
      const multiWord = measure5('order ctrl');

      console.log(
        `[fuzzy-match perf] 100k paths:\n` +
          `  "be/ordsvc":  runs=[${beOrd.durations.map((d) => d.toFixed(2)).join(', ')}]ms median=${beOrd.medianMs.toFixed(2)}ms matched=${beOrd.lastRes.totalMatched}\n` +
          `  "采购审批":   runs=[${zhSkip.durations.map((d) => d.toFixed(2)).join(', ')}]ms median=${zhSkip.medianMs.toFixed(2)}ms matched=${zhSkip.lastRes.totalMatched}\n` +
          `  "order ctrl": runs=[${multiWord.durations.map((d) => d.toFixed(2)).join(', ')}]ms median=${multiWord.medianMs.toFixed(2)}ms matched=${multiWord.lastRes.totalMatched}`,
      );

      expect(beOrd.lastRes.items.length).toBeGreaterThan(0);
      expect(beOrd.lastRes.items.length).toBeLessThanOrEqual(200);
      expect(beOrd.lastRes.items[0]?.path).toBe('backend/erp-order/OrderService.java');
      expect(zhSkip.lastRes.items[0]?.path).toBe('需求文档/ERP 二期/采购审批流程.md');
      expect(multiWord.lastRes.items[0]?.path).toBe(
        'frontend/erp-order/OrderControllerView.tsx',
      );

      // CI 慢机放宽到 < 150ms；真机验收按 < 30ms 核对控制台打印值
      expect(beOrd.medianMs).toBeLessThan(150);
      expect(zhSkip.medianMs).toBeLessThan(150);
      expect(multiWord.medianMs).toBeLessThan(150);
    });
  });
});
