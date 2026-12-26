// renderer/src/stores/big-array-calls.testing.ts
//
// 测试专用辅助模块（文件名以 .testing.ts 结尾——见 AGENTS.md「单元测试文件存放规范」）：只被 *.test.ts 引用，不进应用打包。工作量锁用的全数组方法清单与 spy，
// session.store 与 stream.store 两个 store 的测试共用——方法清单只写一处，免得两边漂
//（设计 2026-12-25 附录 D）。
import { vi } from 'vitest';

/** 工作量锁监控的全数组方法。不含 map / filter：快照对段数组的 map（stream-aggregator.ts 的 snapshot）是设计
 *  G1 允许的 O(段数) 成本，加进来会在段数随事件数增长的形态里误报。
 *  整体复制类（slice / concat / flat / flatMap / toSorted / toReversed / toSpliced / with）自 2026-12-26 起也在监控内；靠迭代器的展开语法 /
 *  Array.from / for…of 不监控——带合成标记的消息每批快照有一次时间线的展开复制（设计 D1），监控了会误报。 */
export const BIG_ARRAY_METHODS = [
  'some', 'sort', 'indexOf', 'lastIndexOf', 'includes', 'find', 'findIndex',
  'forEach', 'every', 'reduce', 'findLast', 'findLastIndex',
  'slice', 'concat', 'flat', 'flatMap', 'toSorted', 'toReversed',
  'toSpliced', 'with',
] as const;

/** 严清单：用在「窗口里没有快照」的场合（如 session.store 的 onIncomingEventBatch）——那里没有合法的大数组 map，
 *  所以把 map / filter 也监控上。 */
export const BIG_ARRAY_METHODS_STRICT = [...BIG_ARRAY_METHODS, 'map', 'filter'] as const;

export type BigArrayMethod = (typeof BIG_ARRAY_METHODS_STRICT)[number];
type ArrayMethod = (this: unknown[], ...args: unknown[]) => unknown;

/** 监控「对大数组调用全数组方法」：run 执行期间给 Array.prototype 的 methods（缺省 BIG_ARRAY_METHODS）各装一个保留原行为的
 *  spy；调用者的 this.length > threshold 时记一次方法名。安装与执行都在 try 里，结束（含抛错）后在 finally 里逆序
 *  mockRestore，再返回记录——断言必须在它返回之后做，免得断言自身的数组操作被记进来 */
export function bigArrayCallsDuring(
  threshold: number,
  run: () => void,
  methods: readonly BigArrayMethod[] = BIG_ARRAY_METHODS,
): string[] {
  const hits: string[] = [];
  const spies: Array<{ mockRestore: () => void }> = [];
  // 方法名是联合类型时 vi.spyOn 的重载对不上——经一个 Record 视图取原方法与装 spy
  const proto = Array.prototype as unknown as Record<BigArrayMethod, ArrayMethod>;
  try {
    for (const name of methods) {
      const original = proto[name];
      spies.push(
        vi.spyOn(proto, name).mockImplementation(function (this: unknown[], ...args: unknown[]) {
          if (this.length > threshold) hits.push(name);
          return Reflect.apply(original, this, args);
        }),
      );
    }
    run();
  } finally {
    for (let i = spies.length - 1; i >= 0; i--) spies[i]!.mockRestore();
  }
  return hits;
}
