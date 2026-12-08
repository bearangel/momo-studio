# 循环规则改用 cron 并提供可视化设置 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 看板任务的循环规则改由 cron 表达式定义，并提供一个不懂 cron 也能用的可视化设置界面；存量规则的行为与展示不变。

**Architecture:** 新增一个零依赖的纯规则模块（解析 / 校验 / 推算 / 摘要 / 形状映射），主进程一份、renderer 一份整文件镜像并用同步锁守住；续期机制不动（仍是上一轮完成后经 `nextRun` 推算下一次）；界面经新 IPC `task:previewRecurrence` 取「接下来几次」；两个弹窗共用一个受控组件 `RecurrenceField`。

**Tech Stack:** TypeScript strict（禁 `any` / `@ts-ignore` / `as any`）、Electron 主进程（CommonJS）、React + Zustand、vitest（electron 经 `scripts/test.mjs`）、现有原子组件（`Segmented` / `Input` / `Select` / `Checkbox` / `CopyButton`）与 lucide-react。不新增任何依赖。

**Spec:** `docs/specs/2026-12-07-cron-recurrence-design.md`（下称「设计」；条款编号 R1–R13、U1–U6 以它为准）

**执行顺序：** Task 1 → 10 可以在 Task 2–9 之前或之间做（Task 10 要停下等负责人看预览）；Task 11–13 必须在 Task 10 获批之后；Task 2 → 3 → 4 → 5 →（6、7、8）→ 9 依次依赖；Task 14、15 收尾。

## Global Constraints

- 所有代码注释、文档、说明用中文；标识符（变量 / 函数 / 类型名）保持英文。
- TypeScript strict：禁止 `any`、`@ts-ignore`、`as any`（ESLint `no-explicit-any: error`）。
- electron 的测试一律经 `cd electron && node scripts/test.mjs <文件>`（ELECTRON_RUN_AS_NODE，ABI 149），不用裸 `vitest` / 裸 `node`；renderer 用 `cd renderer && npx pnpm@9.0.0 vitest run <文件>`。全量命令后面不带位置参数。
- 新写测试的用户数据目录经 `AP_USER_DATA_DIR`（`paths.ts` 的解析函数）取得，不自拼 `~/.momo-studio`；夹具用独立 tmp 目录并在 `afterEach` 关库。
- 写路径红线：任务状态只经 `lifecycle-runs.ts` 写；本计划**不写任何任务状态**，只写 `scheduled_at` 这类非状态列。
- 新 IPC 通道：`renderer/src/ipc/types.d.ts`、`electron/src/preload/index.ts`、主进程 handler 成对修改，两个 workspace 都跑 typecheck。
- renderer 的 `window.api` 桩：新增的通道成员要在**安装桩之前**就放进去（命名空间缓存之后再加成员对组件不可见）。
- renderer 新代码只用语义 token（`bg-surface-*` / `text-secondary` 等），禁标准 Tailwind 色阶类、禁 inline 硬编码颜色；图标用 lucide-react，16px / stroke 1.75。
- 预览门禁（P1）：界面任务（Task 11–13）开工前必须有负责人已确认的预览稿；落码后按预览定值清单逐项核对。
- Conventional Commits：`feat:` / `fix:` / `test:` / `docs:` / `refactor:` / `chore:`，说明用中文。特性提交**不动版本号**（合入 main 时另提交把 alpha 号 +1）。
- 分支：`feat/cron-recurrence`（经 using-git-worktrees 在隔离工作区里做）。

## Review Focus

以下是设计隐含、但最容易漏测的五类输入。每条都已挂到拥有对应代码的任务上。

1. **库里从未生效的坏规则串**（agent 早期写进去的「每天9点」之类）：打开编辑弹窗、看板卡片、续期三处都不能崩，也不能被悄悄改写——Task 3（`nextRun(base, '???')` 仍为 null）、Task 4（校验返回人话错误而非抛错）、Task 5（`describeRecurrence('???') === '???'`）、Task 11（未知规则 → 自定义模式 + 错误 + 保存被禁）。
2. **时间点极密的规则**（`* * * * *`、`0,30 0-23 * * *`）：推算要快，界面上的时刻列表要折叠而不是铺满——Task 3（`* * * * *` 的下一次 = 下一分钟）、Task 11（48 个时刻只列前 12 个）。
3. **夏令时切换日**（02:30 不存在、01:30 出现两次）——Task 3（切到 `America/New_York` 后断言顺延与取先出现的一次）。
4. **agent 传来的边界输入**：空串、6 段带秒、`@daily`、非字符串——Task 6。
5. **旧编码任务在编辑弹窗里保存**：规则换成 `cron:`，而计划开始时间等其他字段原样不动——Task 12。

---

### Task 1: 消费面矩阵落盘（W1–W4）

**Files:**
- Create: `.omo/feature-matrices/2026-12-07-cron-recurrence.md`（gitignored，不入库）

**Interfaces:**
- Consumes: 设计 §5 消费面表（#1–#21，含 6a）。
- Produces: Task 14 回填证据（W5）用的矩阵文件。

- [ ] **Step 1: 重跑三锚 grep，把命令与输出记进矩阵的 W1 节**

```bash
grep -rnE "recurrence|Recurrence" electron/src renderer/src --include="*.ts" --include="*.tsx" | grep -v "\.test\."
grep -rnE "humanizeRecurrence|serializeRecurrence|parseRecurrence" renderer/src --include="*.ts" --include="*.tsx" | grep -v "\.test\."
```

锚③（状态读取点）写「不涉及——本特性不翻转任何状态」。输出与设计 §5 对不上时以 grep 为准，并在矩阵里注明差异。

- [ ] **Step 2: 写 W2 矩阵**

格式照 `.omo/feature-matrices/2026-12-07-plugin-unavailable-followup.md`：列为「消费点 / 分类 / 新建（带新规则的任务）/ 存量（带旧编码的任务）/ 改或不改 + 理由」，行 = 设计 §5 的 #1–#21。表后写四类展示面核对（资源目录页、选择器候选列表、命令引用入口、各编辑器）与「builtin / 只读对象不涉及」。

- [ ] **Step 3: 写 W3 反查与 W4 门禁**

W3：把 Step 1 的每个命中对到行号，写「反查差集为空」或列出未入表的命中并逐个裁定。W4：逐条回答 `momo-feature-scope-rules` 的 8 个是非题，答案引矩阵行号。

- [ ] **Step 4: 核对**

Run: `grep -c "^| " .omo/feature-matrices/2026-12-07-cron-recurrence.md`
Expected: 数据行 ≥ 21，且文件里有 `## W3 反查` 与 `## W4 门禁` 两节。

---

### Task 2: cron 表达式解析与归一（纯规则模块 · 一）

**Files:**
- Create: `electron/src/main/task/recurrence-rule.ts`
- Test: `electron/tests/task/recurrence-rule.test.ts`

**Interfaces:**
- Consumes: 无（零依赖叶子：不 import 数据库 / electron / logger。头注释写明两点——它同时被主进程与 agent 子进程加载；它以整文件复制镜像到 renderer，改任何一份都要同 commit 改另一份，见 Task 9）。
- Produces:

```ts
export interface CronFields {
  minutes: number[];              // 0–59，升序去重
  hours: number[];                // 0–23
  daysOfMonth: number[] | null;   // null = '*'
  months: number[] | null;        // 1–12
  daysOfWeek: number[] | null;    // 0–6，周日 = 0（输入的 7 归一为 0）
}
export type CronParse =
  | { ok: true; expression: string; fields: CronFields }   // expression = 归一后的 5 段
  | { ok: false; error: string };                          // error = 人话（设计附录 B）
export function parseCron(expression: string): CronParse;
```

- [ ] **Step 1: 写失败测试**

```ts
import { describe, it, expect } from 'vitest';
import { parseCron } from '../../src/main/task/recurrence-rule';

describe('parseCron（设计 R2）', () => {
  it('通行写法全部可解析', () => {
    expect(parseCron('0 8-18/2 * * 1-5')).toMatchObject({
      ok: true, fields: { minutes: [0], hours: [8, 10, 12, 14, 16, 18], daysOfMonth: null, months: null, daysOfWeek: [1, 2, 3, 4, 5] },
    });
    expect(parseCron('*/15 9,12 1,15 3-5 MON-FRI').ok).toBe(true);
    expect(parseCron('0 0 * * 7')).toMatchObject({ ok: true, fields: { daysOfWeek: [0] } });
    expect(parseCron('  30   8  * * *  ')).toMatchObject({ ok: true, expression: '30 8 * * *' });
  });
  it('归一：列表排序去重、缩写转数字、7 转 0，且幂等', () => {
    const once = parseCron('0,30,0 18,8-10 * * SUN,SAT');
    expect(once).toMatchObject({ ok: true, expression: '0,30 8-10,18 * * 0,6' });
    expect(once.ok && parseCron(once.expression)).toEqual(once);
  });
  it.each([
    ['0 9 * *', '循环规则需要 5 段（分 时 日 月 周），收到 4 段'],
    ['0 0 9 * * *', '只支持 5 段（分 时 日 月 周），不支持秒或年'],
    ['0 9 L * *', '第 3 段（日）里有不支持的写法「L」'],
    ['0 25 * * *', '小时 25 超出 0–23'],
    ['0 9 1-32 * *', '日的区间 1–32 超出 1–31'],
    ['*/0 * * * *', '步长需大于 0'],
    ['0 22-9 * * *', '小时的区间 22–9 需从小到大'],
  ])('非法输入 %s → 人话报错', (input, error) => {
    expect(parseCron(input)).toEqual({ ok: false, error });
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/task/recurrence-rule.test.ts`
Expected: FAIL（模块不存在）。

- [ ] **Step 3: 实现 `parseCron`**

按空白切分，段数不是 5 直接报段数错（4 段与 6 段各一句）。每段按 `,` 拆列表项，每项形如 `*`、`a`、`a-b`、`a/n`、`a-b/n`：先替换月份 / 星期缩写（只在那两段认），再按各段范围校验，最后排序去重并拼回归一串。`a/n` 展开为「a 到该段上限、步长 n」。

星期段的数值域是 0–7：**单个值**的 `7` 归一成 `0`；**区间的端点**按 0–7 判方向并展开，展开后把 7 映射成 0——所以 `6-7`、`SAT-SUN` 都是「周六到周日」，`0-7` 是整周；归一串里区间端点的 7 原样保留。别名表用 `Map`（或无原型的对象）来查——用普通对象下标查表，`constructor` / `__proto__` 这类继承键会被当成合法缩写。

归一串只做四件事：缩写转数字、星期的 `7` 转 `0`、列表项按起始值排序并去掉**完全相同**的重复项、收拢多余空白。区间与步长原样保留——`5-5` 不收成 `5`，连续的 `8,9,10` 不压成 `8-10`，`8-18/2` 不展开成列表（用户例子入库后必须仍是 `0 8-18/2 * * 1-5`，Task 5 的回读也靠它）。`fields` 里的数值集合才是展开后的结果。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd electron && node scripts/test.mjs tests/task/recurrence-rule.test.ts`
Expected: PASS（9 条）。

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/task/recurrence-rule.ts electron/tests/task/recurrence-rule.test.ts
git commit -m "feat(task): cron 表达式解析与归一——零依赖叶子 recurrence-rule"
```

---

### Task 3: 推算引擎，`nextRun` 分族并兼容旧编码

**Files:**
- Modify: `electron/src/main/task/recurrence-rule.ts`（追加导出）
- Modify: `electron/src/main/task/recurrence.ts:13-52`（`nextRun` 函数体；`spawnNextInstanceIfRecurring` 一行不动）
- Test: `electron/tests/task/recurrence-rule.test.ts`、`electron/tests/task/recurrence.test.ts`

**Interfaces:**
- Consumes: Task 2 的 `parseCron`。
- Produces:

```ts
// recurrence-rule.ts
export type RecurrenceUnit = 'm' | 'h' | 'd';
export type RecurrencePlan =
  | { family: 'interval'; everyN: number; unit: RecurrenceUnit }
  | { family: 'cron'; expression: string };          // 归一后的 5 段，不含 cron: 前缀
/** 严格晚于 from 的下一个匹配时刻（毫秒）；非法表达式或 5 年内无解 → null */
export function nextCronRun(from: number, expression: string): number | null;
/** 接连 count 个下一次：间隔族 = from + k·n·单位；cron 族 = 逐个推进；非法规则 → [] */
export function nextRecurrenceRuns(rule: string, from: number, count: number): number[];
/** 规则串 → 可执行计划；null / 非法 → null。旧编码 daily@ / weekly@ 在这里换算成 cron（设计 R1 / R3） */
export function parseRecurrenceRule(rule: string | null): RecurrencePlan | null;

// recurrence.ts（签名不变）
export function nextRun(from: number, rule: string): number | null;
```

- [ ] **Step 1: 写失败测试（引擎矩阵，追加到 `recurrence-rule.test.ts`）**

```ts
describe('nextCronRun / parseRecurrenceRule / nextRecurrenceRuns（设计 R3）', () => {
  const at = (y: number, mo: number, d: number, h = 0, mi = 0): number => new Date(y, mo - 1, d, h, mi).getTime();
  it('用户例子：周一 08:30 起算 → 当天 10:00；周一 19:30 起算 → 周二 08:00', () => {
    expect(nextCronRun(at(2026, 12, 7, 8, 30), '0 8-18/2 * * 1-5')).toBe(at(2026, 12, 7, 10));
    expect(nextCronRun(at(2026, 12, 7, 19, 30), '0 8-18/2 * * 1-5')).toBe(at(2026, 12, 8, 8));
  });
  it('严格晚于：恰在匹配时刻上起算 → 取下一个（周五 18:00 → 周一 08:00）', () => {
    expect(nextCronRun(at(2026, 12, 11, 18), '0 8-18/2 * * 1-5')).toBe(at(2026, 12, 14, 8));
  });
  it('跨周末、跨月、闰日', () => {
    expect(nextCronRun(at(2026, 12, 11, 10), '0 9 * * 1-5')).toBe(at(2026, 12, 14, 9));
    expect(nextCronRun(at(2026, 2, 1), '0 9 31 * *')).toBe(at(2026, 3, 31, 9));
    expect(nextCronRun(at(2026, 3, 1), '0 0 29 2 *')).toBe(at(2028, 2, 29));
  });
  it('日与周同时受限取「或」；时刻 = 分钟集合 × 小时集合', () => {
    expect(nextCronRun(at(2026, 12, 7), '0 9 15 * 1')).toBe(at(2026, 12, 7, 9));      // 周一命中（不是 15 号）
    expect(nextCronRun(at(2026, 12, 7, 9, 1), '0 9 15 * 1')).toBe(at(2026, 12, 14, 9));
    expect(nextCronRun(at(2026, 12, 7, 8, 1), '15,45 8,12 * * *')).toBe(at(2026, 12, 7, 8, 15));   // 起算点在首个分钟值之前
    expect(nextCronRun(at(2026, 12, 7, 8, 41), '15,45 8,12 * * *')).toBe(at(2026, 12, 7, 8, 45));  // 同小时内取后一个分钟值
    expect(nextCronRun(at(2026, 12, 7, 8, 46), '15,45 8,12 * * *')).toBe(at(2026, 12, 7, 12, 15));
  });
  it('每分钟的规则与 5 年无解', () => {
    expect(nextCronRun(at(2026, 12, 7, 8, 30), '* * * * *')).toBe(at(2026, 12, 7, 8, 31));
    expect(nextCronRun(at(2026, 1, 1), '0 0 31 2 *')).toBeNull();
  });
  it('nextRecurrenceRuns：cron 接连取几个；间隔从 from 起算；非法为空', () => {
    expect(nextRecurrenceRuns('cron:0 9 * * 1-5', at(2026, 12, 11, 10), 3))
      .toEqual([at(2026, 12, 14, 9), at(2026, 12, 15, 9), at(2026, 12, 16, 9)]);
    expect(nextRecurrenceRuns('every:30m', 1000, 2)).toEqual([1000 + 30 * 60_000, 1000 + 60 * 60_000]);
    expect(nextRecurrenceRuns('???', 1000, 2)).toEqual([]);
  });
  it('parseRecurrenceRule：三族 + 旧编码换算', () => {
    expect(parseRecurrenceRule('every:30m')).toEqual({ family: 'interval', everyN: 30, unit: 'm' });
    expect(parseRecurrenceRule('cron:0 9 * * 1')).toEqual({ family: 'cron', expression: '0 9 * * 1' });
    expect(parseRecurrenceRule('daily@09:00')).toEqual({ family: 'cron', expression: '0 9 * * *' });
    expect(parseRecurrenceRule('weekly@1,09:00')).toEqual({ family: 'cron', expression: '0 9 * * 1' });
    expect(parseRecurrenceRule(null)).toBeNull();
    expect(parseRecurrenceRule('???')).toBeNull();
  });
  it('夏令时：不存在的 02:30 顺延到 03:30，重复的 01:30 取先出现的一次（东四区）', () => {
    const prev = process.env.TZ;
    process.env.TZ = 'America/New_York';
    try {
      const spring = nextCronRun(at(2026, 3, 8), '30 2 * * *')!;
      expect(new Date(spring).getUTCHours()).toBe(7);        // 03:30 EDT
      const autumn = nextCronRun(at(2026, 11, 1), '30 1 * * *')!;
      expect(new Date(autumn).getUTCHours()).toBe(5);        // 01:30 EDT（不是 06:30Z 的那一次）
    } finally {
      if (prev === undefined) delete process.env.TZ; else process.env.TZ = prev;
    }
  });
});
```

（2026-12-07 是周一、12-11 是周五。若运行时不认运行期切换 `TZ`，改用 `TZ=America/New_York node scripts/test.mjs <本文件>` 单独跑这一条，并把命令记进 Task 15 的 AGENTS 陷阱表。）

- [ ] **Step 2: 写失败测试（续期与存量回归，改 `recurrence.test.ts`）**

把两处把 `cron:0 9 * * *` 当非法规则的断言（「非法规则 / 非法数值 → null」「链断（规则解析失败）」）换成真正非法的例子 `'???'` 与 `'cron:0 9 * *'`；现有 `nextRun` 用例一个都不改（旧编码的期望值原样保留，它们从此就是存量行为不变的回归锁），并追加：

```ts
it('cron 族经 nextRun 与旧编码走同一引擎；库里的坏规则不抛（设计 R3）', () => {
  expect(nextRun(base, 'cron:0 8-18/2 * * 1-5')).toBe(new Date(2026, 8, 7, 10, 0).getTime());
  expect(nextRun(base, 'cron:0 9 * *')).toBeNull();
  expect(nextRun(base, '???')).toBeNull();
});
it('cron 族续期：子实例的计划时间 = 下一个时间点，规则串原样复制', () => {
  const id = insertTask({
    workspaceId: 'ws1', title: '巡检', description: '', creatorUserId: 'owner',
    status: 'completed', recurrenceRule: 'cron:0 8-18/2 * * 1-5',
    completedAt: new Date(2026, 11, 7, 9, 5).getTime(),   // 周一 09:05 完成
  }).id;
  spawnNextInstanceIfRecurring(id);
  const child = listTasks({ workspaceId: 'ws1', archived: 'exclude' })[0]!;
  expect(child.scheduledAt).toBe(new Date(2026, 11, 7, 10, 0).getTime());
  expect(child.recurrenceRule).toBe('cron:0 8-18/2 * * 1-5');
});
```

- [ ] **Step 3: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/task/recurrence-rule.test.ts tests/task/recurrence.test.ts`
Expected: FAIL（`nextCronRun` 等未导出；`nextRun` 不认 cron）。

- [ ] **Step 4: 实现引擎，并让 `nextRun` 经 `parseRecurrenceRule` 分派**

`nextCronRun`：从 `from` 的本地日期起逐日向后（最多 5 年），先判月字段，再判日——日与周都不是 `*` 时任一匹配即算，否则看被限制的那个；匹配日里遍历分钟集合 × 小时集合的**全部**候选 `new Date(y, mo, d, h, mi)`，取**严格晚于 `from` 的最小值**（钟面到时刻的映射在半小时换挡的时区里不单调，不能取首个命中）。`parseRecurrenceRule` 依次认 `every:`、`cron:`、`daily@` / `weekly@`（换算成 cron 表达式），交 `parseCron`。`recurrence.ts` 的 `nextRun` 删掉三个正则与单位常量，改成委托：`nextRecurrenceRuns(rule, from, 1)[0] ?? null`——间隔与 cron 两族都只在 `recurrence-rule.ts` 里有一份实现。

- [ ] **Step 5: 跑测试确认通过**

Run: `cd electron && node scripts/test.mjs tests/task/recurrence-rule.test.ts tests/task/recurrence.test.ts tests/task/lifecycle-runs-submit.test.ts tests/task/move.test.ts`
Expected: PASS（旧编码的期望值一个没改仍然通过 = 存量行为不变的证明）。

- [ ] **Step 6: 提交**

```bash
git add electron/src/main/task/recurrence-rule.ts electron/src/main/task/recurrence.ts electron/tests/task/recurrence-rule.test.ts electron/tests/task/recurrence.test.ts
git commit -m "feat(task): cron 推算引擎——nextRun 分族并让旧编码走同一引擎"
```

---

### Task 4: 规则校验与归一（写入口共用）

**Files:**
- Modify: `electron/src/main/task/recurrence-rule.ts`（追加导出）
- Test: `electron/tests/task/recurrence-rule.test.ts`

**Interfaces:**
- Consumes: Task 2 `parseCron`、Task 3 `parseRecurrenceRule` / `nextCronRun`。
- Produces:

```ts
export type RecurrenceValidation =
  | { ok: true; rule: string | null }     // rule = 归一后应入库的规则串；空白 → null
  | { ok: false; error: string };        // 人话，不带「循环规则无效：」前缀
export function validateRecurrenceRule(rule: unknown, now?: number): RecurrenceValidation;
```

- [ ] **Step 1: 写失败测试**

```ts
const UNRECOGNIZED = '无法识别的循环规则：按时间点重复请写 5 段 cron 表达式（分 时 日 月 周），按间隔重复请写成 every:30m 这样的形式';

describe('validateRecurrenceRule（设计 R1 / R2 / R5）', () => {
  const NOW = new Date(2026, 0, 1).getTime();
  it('空白与缺省 → 不重复', () => {
    for (const v of [null, undefined, '', '   ']) expect(validateRecurrenceRule(v, NOW)).toEqual({ ok: true, rule: null });
  });
  it('三族都接受，并归一成应入库的形态', () => {
    expect(validateRecurrenceRule('every:30m', NOW)).toEqual({ ok: true, rule: 'every:30m' });
    expect(validateRecurrenceRule('0 8-18/2 * * 1-5', NOW)).toEqual({ ok: true, rule: 'cron:0 8-18/2 * * 1-5' });
    expect(validateRecurrenceRule('cron:0 9 * * MON-FRI', NOW)).toEqual({ ok: true, rule: 'cron:0 9 * * 1-5' });
    expect(validateRecurrenceRule('daily@09:00', NOW)).toEqual({ ok: true, rule: 'cron:0 9 * * *' });
    expect(validateRecurrenceRule('weekly@1,09:00', NOW)).toEqual({ ok: true, rule: 'cron:0 9 * * 1' });
  });
  it('归一后的串再校验一次不变；去前导零；先 trim 再匹配', () => {
    for (const input of ['every:30m', '0 8-18/2 * * 1-5', 'cron:0 9 * * MON-FRI', 'daily@09:00', 'weekly@1,09:00', 'every:00030m', '  every:2h  ']) {
      const once = validateRecurrenceRule(input, NOW);
      expect(once.ok && validateRecurrenceRule(once.rule, NOW)).toEqual(once);
    }
    expect(validateRecurrenceRule('every:00030m', NOW)).toEqual({ ok: true, rule: 'every:30m' });
  });
  it.each([
    ['每周一', UNRECOGNIZED],
    ['every:0m', '间隔需大于 0'],
    ['every:30x', UNRECOGNIZED],
    ['daily@25:00', '小时 25 超出 0–23'],
    ['0 0 31 2 *', '这条规则在未来 5 年内没有运行时间'],
    ['0 9 * *', '循环规则需要 5 段（分 时 日 月 周），收到 4 段'],
    ['0 0 9 * * *', '只支持 5 段（分 时 日 月 周），不支持秒或年'],
    ['every:1000000000000000000000m', '间隔数值超出支持的范围'],
    ['every:9007199254740991m', '间隔数值超出支持的范围'],   // 是安全整数，但乘上单位毫秒数已超出 Date 的上限
    ['*/1000000000000000000000 * * * *', '步长超出支持的范围'],
    ['0 9 ? * *', '第 3 段（日）里有不支持的写法「?」'],
    ['daily', UNRECOGNIZED],
    ['every 30m', UNRECOGNIZED],
    ['@daily', UNRECOGNIZED],
    [42, '循环规则需为字符串'],
  ])('非法输入 %s → 人话报错', (input, error) => {
    expect(validateRecurrenceRule(input, NOW)).toEqual({ ok: false, error });
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/task/recurrence-rule.test.ts`
Expected: FAIL（`validateRecurrenceRule` 未导出）。

- [ ] **Step 3: 实现 `validateRecurrenceRule`**

`null` / `undefined` / 空白 → `null`；非字符串报「需为字符串」。分族识别只写一份——抽一个私有助手，供 `parseRecurrenceRule`（读侧，不 trim）与 `validateRecurrenceRule`（写侧，先 trim）共用，三族的正则、换算模板与间隔下限不得各抄一份。带 `cron:` / `daily@` / `weekly@` 前缀的输入先取表达式或换算，再交 `parseCron`。不带前缀的输入分三种：恰好 5 段的**一律**交 `parseCron`（哪怕是 `0 9 ? * *`，具体的不支持写法报错由它给出）；段数为 4、6、7 且每段只含数字、字母、`*` `,` `-` `/` 的也交 `parseCron`（段数不对的具体报错〔4 段、6 段各一句，附录 B〕由它给出）；其余（`每周一`、`@daily`、`every:30x`、`daily`、`every 30m` 这类自由文本）才给「无法识别」那句。间隔的 n 与 cron 的步长都必须是安全整数，且 n × 单位毫秒数不超过 Date 的上限（8.64×10¹⁵）：否则分别报「间隔数值超出支持的范围」「步长超出支持的范围」——否则归一串会出现科学计数法，读侧认不出来（R2「重复归一不再变化」、R5「写入即校验」）。解析成功后归一——间隔族写 `every:<n><unit>`，cron 族写 `cron:` + 归一表达式，并用 `nextCronRun(now ?? Date.now(), 表达式)` 判 5 年内可达。**全程不抛错**，失败一律走返回值（规则坏不得拖垮调用方）。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd electron && node scripts/test.mjs tests/task/recurrence-rule.test.ts`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/task/recurrence-rule.ts electron/tests/task/recurrence-rule.test.ts
git commit -m "feat(task): 循环规则校验与归一——写入口共用，旧编码读时换算"
```

---

### Task 5: 人话摘要与界面形状的双向映射

**Files:**
- Modify: `electron/src/main/task/recurrence-rule.ts`（追加导出）
- Test: `electron/tests/task/recurrence-rule.test.ts`

**Interfaces:**
- Consumes: Task 4 `validateRecurrenceRule`、Task 2 `parseCron`。
- Produces:

```ts
export type BuilderMode = 'once' | 'interval' | 'daily' | 'weekly' | 'monthly' | 'custom';
export type BuilderTimeKind = 'points' | 'window';
/** 设置界面的模型。用不到的成员保持默认值（数字 0 / 数组空 / 字符串空 / timeKind 'points' / unit 'm'），不写成可选 */
export interface BuilderModel {
  mode: BuilderMode;
  everyN: number;              // interval
  unit: RecurrenceUnit;        // interval
  weekdays: number[];          // weekly，0 = 周日
  monthDays: number[];         // monthly
  timeKind: BuilderTimeKind;   // daily / weekly / monthly
  hours: number[];             // points
  minutes: number[];           // points
  windowStart: string;         // window，'HH:mm'
  windowEveryHours: number;    // window
  windowEnd: string;           // window（截止线），'HH:mm'
  expression: string;          // custom，不含 cron: 前缀
}
export function emptyBuilderModel(mode: BuilderMode): BuilderModel;
export function ruleToBuilder(rule: string | null): BuilderModel;
export function builderToRule(model: BuilderModel): RecurrenceValidation;
export function describeRecurrence(rule: string): string;
```

形状约定（设计 R4）：固定时间点的小时与分钟一律写成逗号列表（不压缩成区间）；时间段写成单个小时区间、步长大于 1 才带 `/n`，起始分钟不大于截止分钟时止时 = 截止小时，否则 = 截止小时 − 1（止时小于起时报「结束时间需晚于第一次运行」）。回读：分钟是单个值且小时是单个区间 → 时间段，否则 → 固定时间点；月受限、或日与周同时受限 → 自定义。识别不了的规则 → 自定义模式，`expression` = 去掉 `cron:` 前缀的原文。回读时小时区间的步长不在 1–23 的（如 `8-18/24`），按固定时间点处理（取展开后的小时集合）——界面生成不出这样的时间段，照原样回读成时间段会让编辑弹窗不动它直接保存也被拒。

- [ ] **Step 1: 写失败测试**

```ts
describe('ruleToBuilder / builderToRule（设计 R4）', () => {
  const userCase = 'cron:0 8-18/2 * * 1-5';
  it('用户例子：回读成「每周 + 工作日 + 时间段」，再生成回去是同一条', () => {
    const m = ruleToBuilder(userCase);
    expect(m).toMatchObject({ mode: 'weekly', weekdays: [1, 2, 3, 4, 5], timeKind: 'window', windowStart: '08:00', windowEveryHours: 2, windowEnd: '18:00' });
    expect(builderToRule(m)).toEqual({ ok: true, rule: userCase });
  });
  it.each([
    ['cron:0 9 * * *', { mode: 'daily', timeKind: 'points', hours: [9], minutes: [0] }],
    ['cron:0 9,12,18 * * *', { mode: 'daily', timeKind: 'points', hours: [9, 12, 18], minutes: [0] }],
    ['cron:30 8,10,12 * * 0,6', { mode: 'weekly', weekdays: [0, 6], timeKind: 'points' }],
    ['cron:0 9 1,15 * *', { mode: 'monthly', monthDays: [1, 15], timeKind: 'points' }],
    ['cron:0 0 1 1 *', { mode: 'custom', expression: '0 0 1 1 *' }],
    ['cron:0 8-18/24 * * *', { mode: 'daily', timeKind: 'points', hours: [8], minutes: [0] }],   // 步长超出 1–23，不回读成时间段
    ['cron:0 9 1 * 1', { mode: 'custom' }],                                       // 日与周同时受限
    ['daily@09:00', { mode: 'daily', timeKind: 'points', hours: [9], minutes: [0] }],   // 旧编码回填
    ['every:30m', { mode: 'interval', everyN: 30, unit: 'm' }],
    ['???', { mode: 'custom', expression: '???' }],                              // 库里的坏规则原样露出
  ])('回读 %s', (rule, expected) => {
    expect(ruleToBuilder(rule)).toMatchObject(expected);
  });
  it.each([
    'cron:0 9 * * *', 'cron:0 9,12,18 * * *', 'cron:0 9 * * 1-5', 'cron:0 9 1,15 * *',
    'cron:0,30 9,18 * * *', 'cron:30 8-17/2 * * 1-5', 'cron:0 8-18 * * *', 'every:2h',
  ])('生成 → 回读 → 再生成，逐形状稳定：%s', (rule) => {
    expect(builderToRule(ruleToBuilder(rule))).toEqual({ ok: true, rule });
  });
  it('模型级幂等：回读 → 生成 → 再回读，模型不变', () => {
    for (const rule of ['cron:0 9,12,18 * * *', 'cron:0 8-18/2 * * 1-5', 'cron:0 9 1,15 * *', 'cron:0 8-18/24 * * *', 'every:2h']) {
      const once = ruleToBuilder(rule);
      const again = builderToRule(once);
      expect(again.ok && ruleToBuilder(again.rule)).toEqual(once);
    }
  });
  it.each<[Partial<BuilderModel>, string]>([
    [{ mode: 'weekly' }, '请至少选择一个星期'],
    [{ mode: 'monthly' }, '请至少选择一个日期'],
    [{ mode: 'daily' }, '请至少选择一个小时'],
    [{ mode: 'daily', hours: [9] }, '请至少选择一个分钟'],
    [{ mode: 'daily', timeKind: 'window', windowStart: '08:00', windowEveryHours: 0, windowEnd: '18:00' }, '每隔的小时数需为 1–23 的整数'],
    [{ mode: 'daily', timeKind: 'window', windowStart: '08:30', windowEveryHours: 2, windowEnd: '08:00' }, '结束时间需晚于第一次运行'],
    [{ mode: 'custom', expression: '0 25 * * *' }, '小时 25 超出 0–23'],
    [{ mode: 'custom', expression: '' }, '请输入 cron 表达式（分 时 日 月 周）'],
  ])('不完整的模型报人话错误：%j', (patch, error) => {
    expect(builderToRule({ ...emptyBuilderModel('daily'), ...patch })).toEqual({ ok: false, error });
  });
  it('固定时间点是小时 × 分钟；时间段按截止线收口', () => {
    expect(builderToRule({ ...emptyBuilderModel('daily'), hours: [9, 18], minutes: [0, 30] })).toEqual({ ok: true, rule: 'cron:0,30 9,18 * * *' });
    expect(builderToRule({ ...emptyBuilderModel('daily'), timeKind: 'window', windowStart: '08:30', windowEveryHours: 2, windowEnd: '17:00' }))
      .toEqual({ ok: true, rule: 'cron:30 8-16/2 * * *' });       // 截止 17:00 早于 17:30 → 小时区间止于 16
  });
});

describe('describeRecurrence（设计 R9、附录 A）', () => {
  it.each([
    ['cron:0 9 * * *', '每天 09:00'],
    ['cron:0 9,12,18 * * *', '每天 09:00、12:00、18:00'],
    ['cron:0 8-18/2 * * 1-5', '周一到周五 08:00–18:00，每 2 小时运行'],
    ['cron:30 8-17/2 * * 1-5', '周一到周五 08:30–16:30，每 2 小时运行'],
    ['cron:0 8-18 * * *', '每天 08:00–18:00，每小时运行'],
    ['cron:0 8-9/2 * * *', '每天 08:00'],                                  // 只跑一次的时间段
    ['cron:0,20 9,10 * * *', '每天 09:00、09:20、10:00、10:20'],           // 分钟没铺满整小时，不是网格
    ['cron:10,40 9,10 * * *', '每天 09:10–10:40，每 30 分钟'],
    ['cron:0 8-18/24 * * *', '每天 08:00'],                                // 步长超出界面范围的区间按固定时间点回读
    ['cron:0 9 * * 0-6', '每天 09:00'],                                    // 全选 7 天
    ['cron:* * * * *', '每 1 分钟'],
    ['cron:0 9 1 * 1', '1 号或周一 09:00'],                                // 日与周同时受限，引擎取或
    ['cron:0 9 * * 0,6', '每周六、周日 09:00'],
    ['cron:0 9 1,15 * *', '每月 1 号、15 号 09:00'],
    ['cron:*/10 * * * *', '每 10 分钟'],
    ['cron:0,30 9-18 * * *', '每天 09:00–18:30，每 30 分钟'],
    ['cron:0 0 1 1 *', '1 月 1 号 00:00'],
    ['cron:15,45 8,12 * * 1-5', '周一到周五 08:15、08:45、12:15、12:45'],
    ['every:30m', '每 30 分钟'],                 // 与现状逐字一致（存量展示不变）
    ['daily@09:00', '每天 09:00'],
    ['weekly@1,09:00', '每周一 09:00'],
    ['???', '???'],
  ])('%s → %s', (rule, text) => {
    expect(describeRecurrence(rule)).toBe(text);
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/task/recurrence-rule.test.ts`
Expected: FAIL（四个函数未导出）。

- [ ] **Step 3: 实现 `emptyBuilderModel` / `ruleToBuilder` / `builderToRule` / `describeRecurrence`**

`ruleToBuilder` 先经 `validateRecurrenceRule` 归一（旧编码因此自然回填到对应模式），再按形状约定拆字段。`describeRecurrence` 走 `ruleToBuilder`：界面形状用自然句式——星期连成一串的写「周一到周五」；时刻排成规则网格的写「起–止，每 N 分钟 / 小时」（步长 1 写「每小时运行」），**规则网格的判据是「小时连续、分钟等差、且分钟个数 × 步长 = 60」**（分钟集合没铺满整小时就不是网格，逐个列出）；否则逐个列出，超过 6 个写成「前几个 等 N 个时刻」；时间段的「止」是**最后一次实际运行的时刻**，最后一次就落在起始小时时直接写 `${起始}`（不写「08:00–08:00」）。自定义模式逐段直译，月 / 日 / 星期在前、时刻在后，日与周同时受限时用「或」连接（引擎取或，如「1 号或周一 09:00」）；实在描述不了返回规则原文。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd electron && node scripts/test.mjs tests/task/recurrence-rule.test.ts`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/task/recurrence-rule.ts electron/tests/task/recurrence-rule.test.ts
git commit -m "feat(task): 循环规则人话摘要与界面形状的双向映射"
```

---

### Task 6: 三个写入口先校验

**Files:**
- Modify: `electron/src/main/task/ipc.handlers.ts:227-271`（`createTaskFromForm`）、`:595-646`（`task:update`）
- Modify: `electron/src/main/agent/tools/task-tools.ts:247-313`（`createTask`）
- Test: `electron/tests/task/ipc-handlers.test.ts`、`electron/tests/agent/tools/task-tools.test.ts`

**Interfaces:**
- Consumes: Task 4 `validateRecurrenceRule`。
- Produces: 三个写入口对非法规则的统一行为——抛 `Error('循环规则无效：' + 人话)`、零写入；合法规则以归一后的形态入库。此后「库里的规则串一定通过了校验」，Task 7–11 都依赖这一点。

- [ ] **Step 1: 写失败测试（`ipc-handlers.test.ts`，追加在 `task:create` 那组 describe 里；缺的 `getTask` / `listTasks` 从 repo 补 import）**

```ts
it('task:create：cron 与旧编码都接受，入库的是归一后的形态', async () => {
  const handler = handlers.get('task:create')!;
  const cron = (await handler!(null, { workspaceId: 'ws1', title: 'A', creatorUserId: 'owner', recurrenceRule: '0 9 * * MON-FRI' })) as TaskRow;
  expect(cron.recurrenceRule).toBe('cron:0 9 * * 1-5');
  const legacy = (await handler!(null, { workspaceId: 'ws1', title: 'B', creatorUserId: 'owner', recurrenceRule: 'daily@09:00' })) as TaskRow;
  expect(legacy.recurrenceRule).toBe('cron:0 9 * * *');
  const blank = (await handler!(null, { workspaceId: 'ws1', title: 'C', creatorUserId: 'owner', recurrenceRule: '  ' })) as TaskRow;
  expect(blank.recurrenceRule).toBeNull();
});
it('task:create：非法规则人话拒绝、零写入', async () => {
  const handler = handlers.get('task:create')!;
  await expect(handler!(null, { workspaceId: 'ws1', title: 'X', creatorUserId: 'owner', recurrenceRule: '0 9 * *' }))
    .rejects.toThrow('循环规则无效：循环规则需要 5 段（分 时 日 月 周），收到 4 段');
  expect(listTasks({ workspaceId: 'ws1' }).filter((t) => t.title === 'X')).toHaveLength(0);
});
it('task:update：规则变了才校验并归一；原样回传与清空不校验', async () => {
  const update = handlers.get('task:update')!;
  const t = insertTask({ workspaceId: 'ws1', title: 'U', creatorUserId: 'owner', recurrenceRule: 'daily@09:00' });
  await update!(null, t.id, { title: 'U2', recurrenceRule: 'daily@09:00' });      // 原样回传：保持旧串
  expect(getTask(t.id)!.recurrenceRule).toBe('daily@09:00');
  await update!(null, t.id, { recurrenceRule: 'cron:0 9,12 * * *' });
  expect(getTask(t.id)!.recurrenceRule).toBe('cron:0 9,12 * * *');
  await update!(null, t.id, { recurrenceRule: null });
  expect(getTask(t.id)!.recurrenceRule).toBeNull();
  await expect(update!(null, t.id, { recurrenceRule: '0 25 * * *' })).rejects.toThrow('循环规则无效：小时 25 超出 0–23');
  expect(getTask(t.id)!.recurrenceRule).toBeNull();                              // 拒绝时不动行
});
```

- [ ] **Step 2: 写失败测试（`task-tools.test.ts`，追加；`getTask` 从 `storage/tasks/repo` 补 import）**

```ts
describe('create_task 的循环规则（设计 R6）', () => {
  const ctx = { workspaceId: 'ws1', creatorUserId: '@owner:home', roomId: null } as unknown as ToolContext;
  it.each([
    ['', null],                                              // 空串 = 不重复
    ['0 9 * * *', 'cron:0 9 * * *'],                          // 裸表达式自动补前缀
    ['every:2h', 'every:2h'],
  ])('recurrenceRule=%j → 入库 %j', async (input, stored) => {
    const tools = new TaskTools();
    const raw = await tools.execute('create_task', { title: 'T', recurrenceRule: input }, ctx);
    const row = getTask((JSON.parse(raw) as { id: string }).id)!;
    expect(row.status).toBe('draft');                         // 无指派 → 草稿，规则照存
    expect(row.recurrenceRule).toBe(stored);
  });
  it.each([
    ['0 0 9 * * *', '只支持 5 段（分 时 日 月 周），不支持秒或年'],
    ['@daily', '无法识别的循环规则'],
  ])('非法输入 %j → 工具报错、不建任务', async (input, text) => {
    const tools = new TaskTools();
    await expect(tools.execute('create_task', { title: 'T', recurrenceRule: input }, ctx)).rejects.toThrow(`循环规则无效：${text}`);
    expect(await listTasks({ workspaceId: 'ws1' })).toHaveLength(0);
  });
  it('非字符串入参：工具报错（既有的参数解析先拦）、不建任务', async () => {
    const tools = new TaskTools();
    await expect(tools.execute('create_task', { title: 'T', recurrenceRule: 42 }, ctx)).rejects.toThrow();
    expect(await listTasks({ workspaceId: 'ws1' })).toHaveLength(0);
  });
});
```

- [ ] **Step 3: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/task/ipc-handlers.test.ts tests/agent/tools/task-tools.test.ts`
Expected: FAIL（非法规则现在被原样入库、不报错）。

- [ ] **Step 4: 落校验**

`createTaskFromForm` 与 `createTask`（路由分支之后、落库之前）：`const v = validateRecurrenceRule(input.recurrenceRule); if (!v.ok) throw new Error(\`循环规则无效：${v.error}\`);` 然后用 `v.rule` 落库并喂给 `inferAutoAccept` / `parseAcceptancePolicy`。`task:update`：补丁带 `recurrenceRule` 键且值与任务行现值不同（`!==`）时校验，通过则以 `v.rule` 覆盖补丁值——与「指派目标只在变化时校验」同一个口径。把既有用例 `expect(created.recurrenceRule).toBe('daily@09:00')` 的期望改成 `'cron:0 9 * * *'`（它从此兼作「旧编码写入即换算」的锁）。

消费面 #8（`read_task` 附带规则摘要）本轮不做：`create_task` 的结果已经带回说明（Task 7）。

- [ ] **Step 5: 跑测试确认通过**

Run: `cd electron && node scripts/test.mjs tests/task/ipc-handlers.test.ts tests/agent/tools/task-tools.test.ts tests/task/relations-ipc.test.ts`
Expected: PASS。

- [ ] **Step 6: 提交**

```bash
git add electron/src/main/task/ipc.handlers.ts electron/src/main/agent/tools/task-tools.ts electron/tests/task/ipc-handlers.test.ts electron/tests/agent/tools/task-tools.test.ts
git commit -m "feat(task): 循环规则写入即校验——task:create / task:update / create_task 三个入口统一拒绝非法规则"
```

---

### Task 7: 首次运行对齐与 `create_task` 的规则回显

**Files:**
- Modify: `electron/src/main/task/recurrence.ts`（追加导出）
- Modify: `electron/src/main/task/move.ts:85-108`（入队分支）
- Modify: `electron/src/main/agent/tools/task-tools.ts`（`createTask`、`create_task` 的参数说明与返回）
- Test: `electron/tests/task/move.test.ts`、`electron/tests/task/activation.test.ts`、`electron/tests/agent/tools/task-tools.test.ts`

**Interfaces:**
- Consumes: Task 3 `nextRun` / `nextRecurrenceRuns`、Task 5 `describeRecurrence`。
- Produces:

```ts
// recurrence.ts
/** 首次运行对齐（设计 R11）：规则属 cron 族且计划开始时间为空 → 返回 now 起算的下一个时间点；否则 null */
export function firstRunAt(rule: string | null, scheduledAt: number | null | undefined, now?: number): number | null;

// create_task 的返回对象新增可选字段（没有规则时不带）
schedule?: { summary: string; nextRuns: string[] };   // nextRuns：本地时间 'YYYY-MM-DD HH:mm'，最多 3 个；间隔族为空数组
```

- [ ] **Step 1: 写失败测试（`move.test.ts`，追加；沿用文件里现有的 `seed` 夹具与 `startMock`）**

```ts
describe('首次运行对齐（设计 R11）', () => {
  const MONDAY_EVENING = new Date(2026, 11, 7, 19, 30).getTime();
  it('draft + cron 规则 + 无计划开始时间 → 入队时排到下一个时间点', async () => {
    vi.useFakeTimers(); vi.setSystemTime(MONDAY_EVENING);
    try {
      const t = seed('draft', { assigneeAgentId: 'i-1', recurrenceRule: 'cron:0 8-18/2 * * 1-5' });
      await executeMove(t.id, { column: 'assigned', groupId: null });
      expect(getTask(t.id)!.status).toBe('assigned');
      expect(getTask(t.id)!.scheduledAt).toBe(new Date(2026, 11, 8, 8, 0).getTime());
    } finally { vi.useRealTimers(); }
  });
  it('显式计划开始时间、间隔族、旧编码：都不对齐', async () => {
    const a = seed('draft', { assigneeAgentId: 'i-1', recurrenceRule: 'cron:0 9 * * *', scheduledAt: 123 });
    const b = seed('draft', { assigneeAgentId: 'i-1', recurrenceRule: 'every:30m' });
    const c = seed('draft', { assigneeAgentId: 'i-1', recurrenceRule: 'daily@09:00' });
    for (const t of [a, b, c]) await executeMove(t.id, { column: 'assigned', groupId: null });
    expect(getTask(a.id)!.scheduledAt).toBe(123);
    expect(getTask(b.id)!.scheduledAt).toBeNull();
    expect(getTask(c.id)!.scheduledAt).toBeNull();
  });
  it('拖进「进行中」立刻跑：计划时间不参与', async () => {
    // 看板只允许 assigned / session_queued 拖进「进行中」（draft 进不了该列）
    const t = seed('assigned', { assigneeAgentId: 'i-1', recurrenceRule: 'cron:0 8-18/2 * * 1-5', scheduledAt: MONDAY_EVENING + 86_400_000 });
    await executeMove(t.id, { column: 'active', groupId: null });
    expect(startMock).toHaveBeenCalledWith(t.id);
    expect(getTask(t.id)!.scheduledAt).toBe(MONDAY_EVENING + 86_400_000);   // 计划时间没被对齐改写
  });
});
```

- [ ] **Step 2: 写失败测试（`activation.test.ts` 追加一条；`task-tools.test.ts` 追加）**

```ts
// activation.test.ts：#T 激活的草稿任务不对齐。工作空间 id 用该文件 beforeEach 里种下的那个
it('#T 激活带 cron 规则的草稿任务：计划开始时间保持为空并就地启动', () => {
  const t = insertTask({ workspaceId: 'ws1', title: '巡检', creatorUserId: 'owner', recurrenceRule: 'cron:0 9 * * *' });
  activateMentionedTasks('sess-9', `#${t.id} 现在就做`);
  expect(getTask(t.id)!.scheduledAt).toBeNull();
  expect(getTask(t.id)!.status).not.toBe('draft');     // 已就地启动或已入队
});

// task-tools.test.ts
it('create_task 带 cron 规则与指派：建即入队，第一次运行排在下一个时间点，结果带回说明与接下来 3 次', async () => {
  vi.useFakeTimers(); vi.setSystemTime(new Date(2026, 11, 7, 19, 30).getTime());
  try {
    const tools = new TaskTools();
    const raw = await tools.execute('create_task', { title: '巡检', recurrenceRule: '0 8-18/2 * * 1-5', assigneeAgentId: 'i-1' }, ctx);
    const row = JSON.parse(raw) as { status: string; scheduledAt: number; schedule: { summary: string; nextRuns: string[] } };
    expect(row.status).toBe('assigned');
    expect(row.scheduledAt).toBe(new Date(2026, 11, 8, 8, 0).getTime());
    expect(row.schedule.summary).toBe('周一到周五 08:00–18:00，每 2 小时运行');
    expect(row.schedule.nextRuns).toEqual(['2026-12-08 08:00', '2026-12-08 10:00', '2026-12-08 12:00']);
  } finally { vi.useRealTimers(); }
});
```

另加两条（Task 6 评审查出：`create_task` 带 `routing` 时 `recurrenceRule` 被静默丢弃；工具路径的旧编码归一没有直接锁）：

```ts
// task-tools.test.ts
it('create_task 同时带 routing 与非空 recurrenceRule → 显式拒绝、不建任务（跨节点任务不带循环规则）', async () => {
  const tools = new TaskTools();
  await expect(
    tools.execute(
      'create_task',
      { title: 'T', recurrenceRule: '0 9 * * *', routing: { mode: 'node', groupId: 'g1', targetNodeId: 'n1' } },
      ctx,
    ),
  ).rejects.toThrow('跨节点任务不支持循环规则：请去掉 recurrenceRule 或 routing');
  expect(await listTasks({ workspaceId: 'ws1' })).toHaveLength(0);
});
it('create_task 带旧编码 daily@09:00 → 入库换算成 cron', async () => {
  const tools = new TaskTools();
  const raw = await tools.execute('create_task', { title: 'T', recurrenceRule: 'daily@09:00' }, ctx);
  expect(getTask((JSON.parse(raw) as { id: string }).id)!.recurrenceRule).toBe('cron:0 9 * * *');
});
```

- [ ] **Step 3: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/task/move.test.ts tests/task/activation.test.ts tests/agent/tools/task-tools.test.ts`
Expected: FAIL（`scheduledAt` 仍为空；返回里没有 `schedule`）。

- [ ] **Step 4: 实现**

`firstRunAt`：**只认原文以 `cron:` 为前缀的规则**（`rule.startsWith('cron:')`）且 `scheduledAt == null` → `nextRun(now ?? Date.now(), rule)`；否则 `null`。不能按换算后的族判——旧编码 `daily@` / `weekly@` 换算后也是 cron 族，但设计 R11 明文「仍是旧编码的存量任务保持『启动即跑第一次』」。`move.ts` 入队分支在 `enqueueTask(id)` 之前加（放在 `submitted` 打回分支之后——打回的返工照旧立刻跑）：

```ts
const aligned = firstRunAt(task.recurrenceRule, task.scheduledAt);
if (aligned !== null) updateTask(id, { scheduledAt: aligned });
```

`createTask` 的 `scheduledAt` 取 `input.scheduledAt ?? (将落 assigned ? firstRunAt(recurrenceRule, null) : undefined)`（此处的 `recurrenceRule` 是 Task 6 校验后的归一值，带 `cron:` 前缀）。`execute` 里三个 `JSON.stringify` 返回点统一先并入 `schedule`（规则非空才有；`summary` 取 `describeRecurrence`，`nextRuns` 取 `nextRecurrenceRuns(rule, Date.now(), 3)` 格式化成「YYYY-MM-DD HH:mm」，间隔族为 `[]`）。

跨节点互斥：`execute` 的 `create_task` 分支里，入参归一之后、调用 `createTask` 之前——`input.routing !== undefined` 且 `input.recurrenceRule` 去首尾空白后非空 → 抛 `Error('跨节点任务不支持循环规则：请去掉 recurrenceRule 或 routing')`。外派链路不转发该字段，静默丢弃会让 agent 以为建成了循环任务。

`recurrenceRule` 的参数说明换成下面的原文：

```
循环规则。不填 = 不重复。按时间点重复：直接写 5 段 cron 表达式（分 时 日 月 周，本机时区，星期 0=周日），如 "0 8-18/2 * * 1-5" 表示周一到周五 8 点到 18 点每 2 小时、"0 9 * * *" 表示每天 09:00。按间隔重复：写 "every:30m" / "every:2h" / "every:1d"（从上一轮完成后起算）。规则无效会拒绝创建。按时间点重复且未填 scheduledAt 时，第一次运行排在规则的下一个时间点。与 routing 互斥（跨节点任务不支持循环规则）
```

- [ ] **Step 5: 跑测试确认通过**

Run: `cd electron && node scripts/test.mjs tests/task/move.test.ts tests/task/move-v2.test.ts tests/task/activation.test.ts tests/task/activation-duplicate.test.ts tests/agent/tools/task-tools.test.ts tests/agent/tools-catalog.test.ts`
Expected: PASS。

- [ ] **Step 6: 提交**

```bash
git add electron/src/main/task/recurrence.ts electron/src/main/task/move.ts electron/src/main/agent/tools/task-tools.ts electron/tests/task/move.test.ts electron/tests/task/activation.test.ts electron/tests/agent/tools/task-tools.test.ts
git commit -m "feat(task): 首次运行对齐到规则的下一个时间点；create_task 回显规则说明与接下来几次"
```

---

### Task 8: `task:previewRecurrence` 预览通道

**Files:**
- Modify: `electron/src/main/task/recurrence.ts`（追加导出）
- Modify: `electron/src/main/task/ipc.handlers.ts:591`（`task:get` 旁）
- Modify: `electron/src/preload/index.ts:700`（`listRecurrenceGroups` 旁）
- Modify: `renderer/src/ipc/types.d.ts:444-558`（`TaskApiSurface`）与 `:662` 附近（`RecurrenceArchiveGroup` 旁）
- Test: `electron/tests/task/ipc-handlers.test.ts`

**Interfaces:**
- Consumes: Task 3 `nextRecurrenceRuns`、Task 4 `validateRecurrenceRule`、Task 5 `describeRecurrence`。
- Produces（Task 11 的组件依赖这里的通道名与返回形状）:

```ts
// recurrence.ts（纯函数，主进程专用）
export interface RecurrencePreviewInput { rule: string; count?: number; from?: number }
export interface RecurrencePreview {
  valid: boolean;
  error: string | null;
  summary: string | null;      // 与看板卡片同一句（describeRecurrence）；非法时为 null
  expression: string | null;   // cron 族：归一后的 5 段（不含前缀）；其余为 null
  nextRuns: number[];          // 毫秒时间戳；间隔族与非法时为 []
}
export function previewRecurrence(input: unknown, now?: number): RecurrencePreview;
// IPC 通道 'task:previewRecurrence'；preload：task.previewRecurrence(input) => invoke<RecurrencePreview>(...)
// types.d.ts：TaskApiSurface.previewRecurrence(input: RecurrencePreviewInput): Promise<RecurrencePreview>;
//   RecurrencePreviewInput / RecurrencePreview 在 types.d.ts 里独立声明，与主进程同形
```

- [ ] **Step 1: 写失败测试（`ipc-handlers.test.ts`，追加）**

```ts
describe('task:previewRecurrence（设计 R7）', () => {
  const NOW = new Date(2026, 11, 7, 19, 30).getTime();
  const preview = (input: unknown): Record<string, unknown> =>
    handlers.get('task:previewRecurrence')!({}, input) as Record<string, unknown>;
  it('合法 cron：摘要、归一表达式、默认 5 次运行时间；返回字段恰好五个', () => {
    const r = preview({ rule: '0 8-18/2 * * MON-FRI', from: NOW });
    expect(r).toMatchObject({ valid: true, error: null, summary: '周一到周五 08:00–18:00，每 2 小时运行', expression: '0 8-18/2 * * 1-5' });
    expect((r.nextRuns as number[]).slice(0, 2)).toEqual([new Date(2026, 11, 8, 8, 0).getTime(), new Date(2026, 11, 8, 10, 0).getTime()]);
    expect(Object.keys(r).sort()).toEqual(['error', 'expression', 'nextRuns', 'summary', 'valid']);
  });
  it('count 夹在 1–10；间隔族没有运行时间列表；旧编码照常', () => {
    expect(preview({ rule: 'cron:0 9 * * *', from: NOW, count: 99 }).nextRuns).toHaveLength(10);
    expect(preview({ rule: 'every:30m', from: NOW })).toMatchObject({ valid: true, summary: '每 30 分钟', expression: null, nextRuns: [] });
    expect(preview({ rule: 'daily@09:00', from: NOW })).toMatchObject({ valid: true, expression: '0 9 * * *' });
  });
  it.each([
    [{ rule: '0 25 * * *' }, '小时 25 超出 0–23'],
    [{ rule: '0 9 * *' }, '循环规则需要 5 段（分 时 日 月 周），收到 4 段'],
    [{}, '循环规则需为字符串'],
    [{ rule: 42 }, '循环规则需为字符串'],
  ])('非法入参 %j → valid=false + 人话', (input, error) => {
    expect(preview(input)).toMatchObject({ valid: false, error, summary: null, nextRuns: [] });
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/task/ipc-handlers.test.ts`
Expected: FAIL（通道不存在）。

- [ ] **Step 3: 实现 `previewRecurrence`、handler、preload、types**

`previewRecurrence`：`input` 非对象或 `rule` 非字符串 → 「循环规则需为字符串」；`validateRecurrenceRule(rule)` 失败 → 透传错误；成功且规则为 null → 全空的成功结果；否则摘要取 `describeRecurrence(v.rule)`，cron 族再取表达式与 `nextRecurrenceRuns(v.rule, from ?? now ?? Date.now(), count 夹在 1–10，缺省 5)`。handler 一行转调；preload 与 `types.d.ts` 按上面的签名成对加。

- [ ] **Step 4: 跑测试与双 typecheck**

Run: `cd electron && node scripts/test.mjs tests/task/ipc-handlers.test.ts` 然后 `npx pnpm@9.0.0 typecheck`
Expected: PASS；typecheck 双 clean。

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/task/recurrence.ts electron/src/main/task/ipc.handlers.ts electron/src/preload/index.ts renderer/src/ipc/types.d.ts electron/tests/task/ipc-handlers.test.ts
git commit -m "feat(task): 新增 task:previewRecurrence——循环规则的校验结果、摘要与接下来几次"
```

---

### Task 9: renderer 镜像与同步锁

**Files:**
- Create: `renderer/src/lib/recurrence-rule.ts`
- Create: `electron/tests/task/recurrence-rule-sync.test.ts`
- Read（暂不删）: `renderer/src/lib/recurrence.ts`（Task 13 在最后一个消费方迁走后删除）

**Interfaces:**
- Consumes: Task 2–5 的 `electron/src/main/task/recurrence-rule.ts`。
- Produces: renderer 侧同名同导出的纯模块 `renderer/src/lib/recurrence-rule.ts`——Task 11–13 从这里 import `describeRecurrence` / `ruleToBuilder` / `builderToRule` / `emptyBuilderModel`。

- [ ] **Step 1: 写失败测试**

```ts
// electron/tests/task/recurrence-rule-sync.test.ts
// 镜像同步锁（先例 board-columns-sync.test.ts）：renderer/src/lib/recurrence-rule.ts 是
// electron/src/main/task/recurrence-rule.ts 的整文件复制（仅头注释不同）。两道锁：
// ① 去掉注释行后源码逐字相同——任何单边改动立刻红；② 同一张用例表跑两侧实现结果相同。
// 路径解析照 runner-lookup-lock.test.ts 的写法（path.resolve(__dirname, …) + readFileSync）。
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import * as main from '../../src/main/task/recurrence-rule';
import * as renderer from '../../../renderer/src/lib/recurrence-rule';

const stripComments = (rel: string): string =>
  fs.readFileSync(path.resolve(__dirname, rel), 'utf8').split('\n').filter((l) => !l.startsWith('//')).join('\n').trim();

describe('recurrence-rule 镜像同步（electron ↔ renderer）', () => {
  it('导出名单一致，去掉注释后源码逐字相同', () => {
    expect(Object.keys(renderer).sort()).toEqual(Object.keys(main).sort());
    expect(stripComments('../../../renderer/src/lib/recurrence-rule.ts')).toBe(stripComments('../../src/main/task/recurrence-rule.ts'));
  });
  const RULES: Array<string | null> = [null, 'every:30m', 'daily@09:00', 'weekly@1,09:00', 'cron:0 9 * * *', 'cron:0 8-18/2 * * 1-5', 'cron:0 0 1 1 *', '???'];
  it('同一张用例表：校验 / 摘要 / 回读 / 推算 四个面结果相同', () => {
    for (const rule of RULES) {
      const text = rule ?? '';
      expect(renderer.validateRecurrenceRule(rule)).toEqual(main.validateRecurrenceRule(rule));
      expect(renderer.describeRecurrence(text)).toBe(main.describeRecurrence(text));
      expect(renderer.ruleToBuilder(rule)).toEqual(main.ruleToBuilder(rule));
      expect(renderer.nextRecurrenceRuns(text, 1_700_000_000_000, 3)).toEqual(main.nextRecurrenceRuns(text, 1_700_000_000_000, 3));
    }
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/task/recurrence-rule-sync.test.ts`
Expected: FAIL（renderer 文件不存在）。

- [ ] **Step 3: 复制镜像**

把 `electron/src/main/task/recurrence-rule.ts` 整文件复制为 `renderer/src/lib/recurrence-rule.ts`，只改头部 `//` 注释（说明它是镜像、改任何一份都要同 commit 改另一份、同步锁在本测试）。文件里不得出现只有一侧才有的 import。

- [ ] **Step 4: 跑测试与双 typecheck**

Run: `cd electron && node scripts/test.mjs tests/task/recurrence-rule-sync.test.ts` 然后 `npx pnpm@9.0.0 typecheck`
Expected: PASS；typecheck 双 clean。

- [ ] **Step 5: 提交**

```bash
git add renderer/src/lib/recurrence-rule.ts electron/tests/task/recurrence-rule-sync.test.ts
git commit -m "feat(recurrence): renderer 镜像纯规则模块，加源码与行为双重同步锁"
```

---

### Task 10: 预览门禁——`RecurrenceField` 视觉稿（P1，含人工停点）

**Files:**
- Create: `.omo/previews/2026-12-07-cron-recurrence.html`（gitignored）
- Create: `.superpowers/sdd/2026-12-07-cron-recurrence/preview-values.md`（获批后的定值清单；gitignored）

**Interfaces:**
- Consumes: 设计 R4 / R10 / R12 / R13、Task 5 的形状约定与 `describeRecurrence` 的措辞、Task 8 的返回形状。
- Produces: 负责人确认过的界面稿 + 定值清单——Task 11 的唯一视觉依据。**本任务由控制会话执行**（要停下等负责人），等待期间可以照常派发 Task 2–9。

- [ ] **Step 1: 按 `momo-ui-preview-rules` 出稿**

加载该技能后照做：独立无构建 HTML；从 `renderer/src/styles/globals.css` 复制 `:root` 与 `.dark` 两套变量，明暗并排；before（现有的「循环规则」下拉 + 条件输入）/ after 并排；after 覆盖六种模式——不重复、间隔、每天 + 固定时间点、每周 + 时间段（填用户的例子）、每月、自定义（含一条报错）；另画「计划开始」下方新增的说明行。容器宽度取两个弹窗的实际内宽（`EditTaskDialog` 480、`CreateTaskDialog` 520，各减去 Dialog 的左右内边距）。另画三个角落态：规则文字很长、一天内时刻很多（24 小时 × 分钟 00 / 30）需要折叠、看板卡片上规则文字单行截断。数据用真实长度的中文（标题「工作日巡检」等），不写占位空壳；动效 / 展开态用多状态并排，不写交互脚本。

- [ ] **Step 2: 打开并等负责人确认**

Run: `open .omo/previews/2026-12-07-cron-recurrence.html`
Expected: 负责人明确答复同意（或提修改意见 → 改稿 → 再确认）。**未确认不得开始 Task 11。**

- [ ] **Step 3: 抽定值清单**

把获批稿里的每个布局定值（宽度、高度、字号、间距、图标名、token、hover / 选中态样式、折叠阈值、新增文案）逐条列进 `preview-values.md`，每条后面留一个待勾的核对格。

---

### Task 11: `RecurrenceField` 组件

**Files:**
- Create: `renderer/src/components/task-board/RecurrenceField.tsx`
- Create: `renderer/src/components/task-board/RecurrenceField.test.tsx`
- Modify: `docs/dev/design-system.md`（§4 下新增「4.3 循环规则设置组件（2026-12-07 起）」，两三行登记组件与用途）

**Interfaces:**
- Consumes: Task 9 的镜像模块；Task 8 的 `ipc.task.previewRecurrence`；原子组件 `Segmented` / `Input` / `Select` / `Checkbox` / `CopyButton`；Task 10 的定值清单。
- Produces（Task 12 依赖）:

```ts
export interface RecurrenceFieldProps {
  /** 规则串本身（真相）；null = 不重复。只在挂载时读取——弹窗每次打开都会重新挂载 */
  value: string | null;
  /** 模型每次变化都会回调：rule = 此刻应保存的规则（不完整或非法时为 null），error = 就地错误（无错为 null） */
  onChange: (next: { rule: string | null; error: string | null }) => void;
  disabled?: boolean;
}
export function RecurrenceField({ value, onChange, disabled }: RecurrenceFieldProps): JSX.Element;
```

可访问名（测试与预览稿共用；获批预览若改了文案，同步改这里与测试）：分段控件 `aria-label="循环规则"`，六个选项「不重复 / 间隔 / 每天 / 每周 / 每月 / 自定义」；间隔的数值框 `间隔数值`、单位下拉 `单位`；星期按钮 `星期一`…`星期日`（`aria-pressed`），快捷按钮「工作日」「周末」；每月的日期按钮 `1 日`…`31 日`；时间方式两个单选「在固定时间点运行」「在时间段内重复」；小时按钮 `8 点`…`23 点`（`aria-pressed`）；分钟按钮 `0 分` `15 分` `30 分` `45 分` 与「其他分钟」输入；时间段三个输入 `起始时间` `每隔小时数` `结束时间`；自定义输入框 `Cron 表达式`；时刻列表一行以「运行时刻：」开头；错误文案 `role="alert"`。

- [ ] **Step 1: 写失败测试**

```tsx
// RecurrenceField.test.tsx —— 桩在安装前就带好 previewRecurrence
const preview = vi.fn();
const T = (day: number, hour: number): number => new Date(2026, 11, day, hour).getTime();
const RULES: Record<string, { summary: string; nextRuns: number[] }> = {
  'cron:0 8-18/2 * * 1-5': { summary: '周一到周五 08:00–18:00，每 2 小时运行', nextRuns: [T(8, 8), T(8, 10), T(8, 12), T(8, 14), T(8, 16)] },
  'cron:0 9,18 * * *': { summary: '每天 09:00、18:00', nextRuns: [T(8, 9)] },
};
beforeEach(() => {
  preview.mockReset().mockImplementation(async ({ rule }: { rule: string }) =>
    RULES[rule]
      ? { valid: true, error: null, ...RULES[rule], expression: rule.slice(5) }
      : { valid: false, error: '无法预览', summary: null, expression: null, nextRuns: [] });
  (globalThis as unknown as { window: object }).window = { api: { task: { previewRecurrence: preview } } };
});

it('不重复：只有分段控件', () => {
  const onChange = vi.fn();
  render(<RecurrenceField value={null} onChange={onChange} />);
  expect(screen.getByRole('radio', { name: '不重复' })).toHaveAttribute('aria-checked', 'true');
  expect(screen.queryByText(/运行时刻：/)).toBeNull();
  expect(onChange).toHaveBeenLastCalledWith({ rule: null, error: null });
});
it('用户的例子：点出「每周 · 工作日 · 时间段 08:00 每 2 小时到 18:00」', async () => {
  const onChange = vi.fn();
  render(<RecurrenceField value={null} onChange={onChange} />);
  await userEvent.click(screen.getByRole('radio', { name: '每周' }));
  await userEvent.click(screen.getByRole('button', { name: '工作日' }));
  await userEvent.click(screen.getByLabelText('在时间段内重复'));
  fireEvent.change(screen.getByLabelText('起始时间'), { target: { value: '08:00' } });   // time / number 输入用 change
  fireEvent.change(screen.getByLabelText('每隔小时数'), { target: { value: '2' } });
  fireEvent.change(screen.getByLabelText('结束时间'), { target: { value: '18:00' } });
  expect(onChange).toHaveBeenLastCalledWith({ rule: 'cron:0 8-18/2 * * 1-5', error: null });
  expect(await screen.findByText('周一到周五 08:00–18:00，每 2 小时运行')).toBeInTheDocument();
  expect(preview).toHaveBeenCalledTimes(1);                                   // 防抖后只发一次
  expect(preview).toHaveBeenLastCalledWith({ rule: 'cron:0 8-18/2 * * 1-5' });
  expect(screen.getByText('Cron 表达式').closest('details')).toBeInTheDocument();   // 默认折叠
});
it('固定时间点是小时 × 分钟，并当场列出运行时刻', async () => {
  const onChange = vi.fn();
  render(<RecurrenceField value={null} onChange={onChange} />);
  await userEvent.click(screen.getByRole('radio', { name: '每天' }));
  await userEvent.click(screen.getByRole('button', { name: '9 点' }));
  await userEvent.click(screen.getByRole('button', { name: '18 点' }));
  await userEvent.click(screen.getByRole('button', { name: '0 分' }));
  expect(onChange).toHaveBeenLastCalledWith({ rule: 'cron:0 9,18 * * *', error: null });
  expect(await screen.findByText('每天 09:00、18:00')).toBeInTheDocument();
  expect(screen.getByText(/运行时刻：09:00、18:00/)).toBeInTheDocument();
});
it.each<[string, string, string[]]>([
  ['daily@09:00', '每天', ['9 点', '0 分']],
  ['every:30m', '间隔', []],
  ['cron:0 9 * * 1-5', '每周', ['星期一', '星期二', '星期三', '星期四', '星期五']],
  ['cron:0 9 1,15 * *', '每月', ['1 日', '15 日']],
  ['cron:0 0 1 1 *', '自定义', []],
])('旧规则 %s 回填成「%s」', (value, mode, pressed) => {
  render(<RecurrenceField value={value} onChange={vi.fn()} />);
  expect(screen.getByRole('radio', { name: mode })).toHaveAttribute('aria-checked', 'true');
  for (const name of pressed) expect(screen.getByRole('button', { name })).toHaveAttribute('aria-pressed', 'true');
});
it('库里的坏规则：落进自定义模式、原样露出、传出「保存被禁」的信号', () => {
  const onChange = vi.fn();
  render(<RecurrenceField value="???" onChange={onChange} />);
  expect((screen.getByLabelText('Cron 表达式') as HTMLInputElement).value).toBe('???');
  expect(onChange).toHaveBeenLastCalledWith({ rule: null, error: expect.stringContaining('无法识别的循环规则') });
  expect(screen.getByRole('alert')).toBeInTheDocument();
});
it('自定义输入非法：就地报错，规则回传 null', async () => {
  const onChange = vi.fn();
  render(<RecurrenceField value={null} onChange={onChange} />);
  await userEvent.click(screen.getByRole('radio', { name: '自定义' }));
  await userEvent.type(screen.getByLabelText('Cron 表达式'), '0 25 * * *');
  await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('小时 25 超出 0–23'));   // 输入途中的半截表达式会先报别的错
  expect(onChange).toHaveBeenLastCalledWith({ rule: null, error: '小时 25 超出 0–23' });
});
it('不完整的模型：选了「每周」还没选星期 → 报「请至少选择一个星期」', async () => {
  const onChange = vi.fn();
  render(<RecurrenceField value={null} onChange={onChange} />);
  await userEvent.click(screen.getByRole('radio', { name: '每周' }));
  expect(onChange).toHaveBeenLastCalledWith({ rule: null, error: '请至少选择一个星期' });
});
it('时刻很多时折叠：24 小时 × 分钟 00/30 → 只列前 12 个并写「等共 48 个时刻」', () => {
  render(<RecurrenceField value="cron:0,30 0-23 * * *" onChange={vi.fn()} />);
  expect(screen.getByText(/等共 48 个时刻/)).toBeInTheDocument();
  expect(screen.getAllByRole('button', { pressed: true })).toHaveLength(26);   // 24 个小时 + 2 个分钟
});
it('预览通道报非法时显示它的人话', async () => {
  render(<RecurrenceField value="cron:0 9 * * *" onChange={vi.fn()} />);
  preview.mockResolvedValueOnce({ valid: false, error: '来自主进程的报错', summary: null, expression: null, nextRuns: [] });
  expect(await screen.findByRole('alert')).toHaveTextContent('来自主进程的报错');
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/task-board/RecurrenceField.test.tsx`
Expected: FAIL（组件不存在）。

- [ ] **Step 3: 实现组件**

挂载时 `ruleToBuilder(value)` 建模；模型每次变化即 `builderToRule` → `onChange`，并以 250ms 防抖调 `ipc.task.previewRecurrence({ rule })` 刷新摘要块与错误（迟到响应按规则串比对丢弃）。分段控件用 `Segmented`；小时 / 分钟 / 星期 / 日期是带 `aria-pressed` 的切换按钮；「运行时刻：」一行由模型本地算出（小时 × 分钟，按时刻排序，超过 12 个截断并缀「等共 N 个时刻」）；Cron 表达式放原生 `<details>` 里，值取预览返回的 `expression`，旁放 `CopyButton`。颜色 / 间距全部用语义 token，类名与数值照 Task 10 的定值清单逐条落实。在 `docs/dev/design-system.md` §4 登记：`RecurrenceField`（受控、值即规则串、预览经 `task:previewRecurrence`）。

- [ ] **Step 4: 跑测试与门禁**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/task-board/RecurrenceField.test.tsx` 然后 `npx pnpm@9.0.0 typecheck && npx pnpm@9.0.0 lint`
Expected: PASS；typecheck / lint 0 错误。

- [ ] **Step 5: 对定值清单逐项核对并提交**

Run: `grep -nE "max-w-|w-\[|h-\[|text-\[|gap-|px-|py-" renderer/src/components/task-board/RecurrenceField.tsx`
Expected: 每条定值都能在输出里指到对应的类名；`preview-values.md` 的核对格全部打勾。

```bash
git add renderer/src/components/task-board/RecurrenceField.tsx renderer/src/components/task-board/RecurrenceField.test.tsx docs/dev/design-system.md
git commit -m "feat(recurrence): RecurrenceField——按频率切换的循环规则设置组件"
```

---

### Task 12: 两个弹窗接入 `RecurrenceField`

**Files:**
- Modify: `renderer/src/components/im/CreateTaskDialog.tsx:35,77,181-189,248-252,391-401,416,882-938,976`
- Modify: `renderer/src/components/task-board/EditTaskDialog.tsx:26,44,73-83,116-122,170-177,187,294-341,376`
- Test: `renderer/src/components/im/CreateTaskDialog.test.tsx`、`renderer/src/components/task-board/EditTaskDialog.test.tsx`

**Interfaces:**
- Consumes: Task 11 `RecurrenceField`。
- Produces: 两个弹窗里原来的六个循环状态变量、`RecurrenceKind` 类型、`serializeRecurrence` 调用全部删除，换成一个状态 `recurrence: { rule: string | null; error: string | null }`；提交载荷 `recurrenceRule: recurrence.rule`；`recurrence.error !== null` 时提交按钮禁用（并入 `EditTaskDialog.tsx:376` 的 `disabled={…}` 与 `CreateTaskDialog.tsx:976` 用的 `canSubmit`）。

- [ ] **Step 1: 改写并追加失败测试**

两个测试文件的 `mockApi.task` 在**定义处**加 `previewRecurrence: vi.fn().mockResolvedValue({ valid: true, error: null, summary: '每天 09:00', expression: '0 9 * * *', nextRuns: [] })`。`EditTaskDialog.test.tsx` 里「循环任务 recurrenceRule 反解析预填（daily@09:00 → 每天）」换成下面两条（提交按钮的可访问名以文件现状为准）：

```tsx
it('旧编码任务回填成「每天 09:00」；原样保存后规则换成 cron，计划开始时间等其他字段不动', async () => {
  renderDialog(makeTask({ status: 'draft', recurrenceRule: 'daily@09:00', scheduledAt: 1735689600000 }));
  await screen.findByText('编辑任务 #T-001');
  expect(screen.getByRole('radio', { name: '每天' })).toHaveAttribute('aria-checked', 'true');
  expect(screen.getByRole('button', { name: '9 点' })).toHaveAttribute('aria-pressed', 'true');
  fireEvent.submit(screen.getByRole('button', { name: '保存' }).closest('form')!);
  await waitFor(() => expect(mockApi.task.update).toHaveBeenCalled());
  const patch = mockApi.task.update.mock.calls[0]![1] as { recurrenceRule: string | null; scheduledAt: number | null };
  expect(patch.recurrenceRule).toBe('cron:0 9 * * *');
  expect(patch.scheduledAt).toBe(1735689600000);
});
it('循环规则报错时保存被禁用', async () => {
  renderDialog(makeTask({ status: 'draft', recurrenceRule: '???' }));
  await screen.findByRole('alert');
  expect(screen.getByRole('button', { name: '保存' })).toBeDisabled();
});
```

`CreateTaskDialog.test.tsx` 追加：「选了带循环的规则且用户没动过验收方式 → 自动验收被选中；选回不重复 → 人工验收」（单选的可访问名沿用现有的验收方式文案）。

`EditTaskDialog.test.tsx` 另加两条锁（Task 6 评审带过来的——旧的编辑弹窗每次保存都发 `recurrenceRule: null`，会把规则清空）：带 cron 规则的任务打开后不改规则直接保存，补丁里的规则串原样（如 `cron:0 8-18/2 * * 1-5`）；不带规则的任务保存，补丁里的规则是 `null`。

- [ ] **Step 2: 跑测试确认失败**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/task-board/EditTaskDialog.test.tsx src/components/im/CreateTaskDialog.test.tsx`
Expected: FAIL（找不到分段控件）。

- [ ] **Step 3: 接入**

两个弹窗：import `RecurrenceField`，状态换成 `recurrence`——**这个状态只由组件的 `onChange` 写入**（2026-12-08 派 Task 12 前的控制会话修订）。组件只在挂载时读 `value`，而同一次提交里子组件的 effect 先于父组件的 effect 执行；若在「打开时的重置 effect」里再设 `recurrence`，组件挂载时回调的归一规则 / 错误会被随后执行的父组件重置覆盖成原始串 + `error: null`——旧编码不再归一入库、库里带坏规则的任务保存也不被禁用。所以：`value` 传**打开瞬间的任务规则快照**（编辑弹窗 `task.recurrenceRule ?? null`，新建弹窗 `null`），不要传 `recurrence.rule`；`recurrence` 的初值是 `{ rule: null, error: null }`，清零放在**关闭时**（`open` 变 false 的 effect 里 `setRecurrence({ rule: null, error: null })`——两个弹窗关闭时都 `return null`，重新打开即重新挂载，组件会按新快照重新回调）；`<RecurrenceField value={…} onChange={setRecurrenceLinked} />` 放在原「循环规则」下拉的位置（紧接优先级之后）；`setRecurrenceLinked` 在新建弹窗里顺带做验收联动——用户没显式选过验收方式时，`next.rule` 非空 → 自动、为空 → 人工（联动只按 `next.rule` 与「用户动过」标记算，不带按调用次数计的副作用——`main.tsx` 开着 `React.StrictMode`，开发模式下挂载那次回调会发两次）。「计划开始」输入框下加一行说明「留空：带时间点规则的任务，启动后等到下一个时间点再跑」（文案与显示条件以获批预览为准）；提交载荷与禁用条件按上面的 Interfaces。

- [ ] **Step 4: 跑测试与门禁**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/task-board/EditTaskDialog.test.tsx src/components/im/CreateTaskDialog.test.tsx` 然后 `npx pnpm@9.0.0 typecheck && npx pnpm@9.0.0 lint`
Expected: PASS；0 错误。

- [ ] **Step 5: 提交**

```bash
git add renderer/src/components/im/CreateTaskDialog.tsx renderer/src/components/task-board/EditTaskDialog.tsx renderer/src/components/im/CreateTaskDialog.test.tsx renderer/src/components/task-board/EditTaskDialog.test.tsx
git commit -m "feat(task-board): 新建 / 编辑任务弹窗接入 RecurrenceField"
```

---

### Task 13: 看板卡片与任务详情的规则文字；删除旧库

**Files:**
- Modify: `renderer/src/components/task-board/BoardCard.tsx:27,229-234`
- Modify: `renderer/src/components/task-board/TaskDetailPanel.tsx:60,571`
- Delete: `renderer/src/lib/recurrence.ts`、`renderer/src/lib/recurrence.test.ts`
- Test: `renderer/src/components/task-board/BoardCard.test.tsx`、`renderer/src/components/task-board/TaskDetailPanel.test.tsx`

**Interfaces:**
- Consumes: Task 9 `describeRecurrence`。
- Produces: 无新接口；此后 `grep -rn "humanizeRecurrence" renderer/src electron/src` 无输出。

- [ ] **Step 1: 写失败测试**

```tsx
// BoardCard.test.tsx（夹具工厂名以文件现状为准）
it('循环规则文字单行截断，悬停提示给全文（设计 R10）', () => {
  const text = '周一到周五 08:15、08:45、12:15、12:45';
  render(<BoardCard task={{ ...baseTask, recurrenceRule: 'cron:15,45 8,12 * * 1-5' }} selected={false} onSelect={() => {}} />);
  expect(screen.getByText(text).closest('.truncate')).toHaveAttribute('title', text);
});

// TaskDetailPanel.test.tsx
it('循环规则显示摘要全文', async () => {
  renderPanel(makeTask({ recurrenceRule: 'cron:0 8-18/2 * * 1-5' }));
  expect(await screen.findByText('周一到周五 08:00–18:00，每 2 小时运行')).toBeInTheDocument();
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/task-board/BoardCard.test.tsx src/components/task-board/TaskDetailPanel.test.tsx`
Expected: FAIL（现显示的是规则原文）。

- [ ] **Step 3: 换摘要函数、加截断、删旧库**

两处 `humanizeRecurrence` 换成镜像模块的 `describeRecurrence`；卡片那一项改成外层 `inline-flex min-w-0 max-w-full items-center gap-1`、图标 `shrink-0`、文字 `truncate` + `title`（与同一行执行者名字的截断写法一致）。确认 `renderer/src` 再无旧库的 import 后，删除 `renderer/src/lib/recurrence.ts` 与它的测试。

- [ ] **Step 4: 跑测试与门禁**

Run: `cd renderer && npx pnpm@9.0.0 vitest run src/components/task-board/BoardCard.test.tsx src/components/task-board/TaskDetailPanel.test.tsx` 然后 `npx pnpm@9.0.0 typecheck && npx pnpm@9.0.0 lint`
Expected: PASS；0 错误；`grep -rn "humanizeRecurrence" renderer/src electron/src` 无输出。

- [ ] **Step 5: 提交**

```bash
git add renderer/src/components/task-board/BoardCard.tsx renderer/src/components/task-board/TaskDetailPanel.tsx renderer/src/components/task-board/BoardCard.test.tsx renderer/src/components/task-board/TaskDetailPanel.test.tsx
git rm renderer/src/lib/recurrence.ts renderer/src/lib/recurrence.test.ts
git commit -m "feat(task-board): 卡片与详情显示循环规则的人话摘要，卡片单行截断；删除旧 recurrence 库"
```

---

### Task 14: 全量门禁、真机验收、矩阵回填

**Files:**
- Modify: `.omo/feature-matrices/2026-12-07-cron-recurrence.md`（追加 W5 节）
- Create: `.omo/qa-reports/2026-12-07-cron-recurrence/report.md`（gitignored）

**Interfaces:**
- Consumes: Task 1–13 的全部产出；`momo-acceptance` 技能（隔离实例 + CDP 接管）。
- Produces: 设计 §7 九条验收标准的证据。

- [ ] **Step 1: 全量门禁（两个 workspace 依次各跑一遍）**

Run: `npx pnpm@9.0.0 typecheck && npx pnpm@9.0.0 lint`
Run: `cd electron && node scripts/test.mjs`
Run: `cd renderer && npx pnpm@9.0.0 vitest run`
Expected: 0 错误；两套全绿。记下汇总行的文件数 / 用例数，与基线（electron 738 文件 / 7963 用例、renderer 296 文件 / 4635 用例，各含 10 条平台条件跳过）比较——净增数要与本计划新增的用例对得上。

- [ ] **Step 2: 真机验收**

加载 `momo-acceptance`，用隔离实例按它的流程跑设计 §7 的 1–9。至少一条存量任务（先以旧编码 `daily@09:00` 造一条任务再打开）、一条经会话让 agent 调 `create_task` 建出的任务。P1 事后对照：按 `preview-values.md` 逐项在真实 App 上核（`getComputedStyle` 抽查 + 截图）。报告按技能的模板落到上面的路径。

- [ ] **Step 3: 矩阵回填（W5）**

矩阵每格补「已验证」证据（测试名 / 报告里的测试点编号 / 截图名），没验证的显式写「待验证」。

- [ ] **Step 4: 修复与提交**

验收发现的缺陷先写回归锁再修（`momo-debug-rules`、`momo-test-rules`），逐个 `fix:` 提交。矩阵与报告在 gitignored 目录，不提交。

---

### Task 15: 文档收尾

**Files:**
- Modify: `CHANGELOG.md:9` 之前（新增「未发布」小节）
- Modify: `AGENTS.md`（项目概述、「架构关键点」、「常见陷阱」的测试命令行那一格、「关键文档」）
- Modify: `docs/specs/2026-09-07-task-execution-runtime-design.md:162` 与 `:227`（§7、§11 就地加注）
- Modify: `docs/specs/2026-12-07-cron-recurrence-design.md`（状态头回填 + 「实施期修订」附录）

**Interfaces:**
- Consumes: Task 14 的门禁数字与验收报告。
- Produces: 无代码接口。

- [ ] **Step 1: CHANGELOG 新增小节**

在 `## [未发布] — 插件总闸覆盖插件智能体…` 之前插入 `## [未发布] — 循环规则改用 cron 并提供可视化设置`：首段引设计路径与取舍一句话（「cron 表达式就是规则本身——界面、手写、agent 三个入口一种存法」），下面分「规则与引擎」「写入口与 agent 工具」「界面」三小节，每条带提交短哈希；写明三处行为变化（规则写入即校验、首次运行对齐、`create_task` 收裸表达式）与指向设计 §6 的已知限制。

- [ ] **Step 2: AGENTS.md 四处**

项目概述加一条（一句话 + 设计 / 计划 / 矩阵 / 验收报告路径）；「架构关键点」加一条「循环规则（cron + 可视化设置，2026-12-07）」，写明：规则三族与读时换算、界面生成的形状必须可回读、纯逻辑两侧镜像 + 同步锁、预览只在主进程算、首次运行对齐的三处边界、反目标（给界面加回裸表达式主入口 / 让存量任务的文字或续期时间变化 / 单边改镜像）；测试命令行那一格追加本次全量取数；「关键文档」加设计与计划两行。

- [ ] **Step 3: 旧设计加注与新设计回填**

`2026-09-07-task-execution-runtime-design.md` 的 §7 标题下与 §11 各加一行加注：「2026-12-07 起由 `docs/specs/2026-12-07-cron-recurrence-design.md` 取代：规则改由 cron 表达式定义，D5 失效；续期机制（§7.2）不变」。新设计的状态头回填分支名、首末提交、验收报告路径，并追加「实施期修订」附录（执行中对设计的每一处偏离，编号 R-P1 起）。

- [ ] **Step 4: 提交**

```bash
git add CHANGELOG.md AGENTS.md docs/specs/2026-09-07-task-execution-runtime-design.md docs/specs/2026-12-07-cron-recurrence-design.md
git commit -m "docs: 循环规则改用 cron——CHANGELOG、AGENTS 要点、旧设计加注与设计状态回填"
```

- [ ] **Step 5: 收尾认知维护**

按 AGENTS.md 的 AOCI 收尾原则，受管理对象已到最终稳定状态后调用一次 `aoci_maintain`，按它的返回提交本批条目；之后不要再改受管理对象，也不要重复调用。

---

## 执行期核对（2026-12-08，Task 15 追加；不改写上方正文）

计划里各任务写下的用例数与 RED/GREEN 基数是**起草时的数**，不是入库后的实际数——例如 Task 2 Step 4 写「PASS（9 条）」，而 `electron/tests/task/recurrence-rule.test.ts` 现有 146 条。入库测试的实际条数以测试文件为准。计划与实现的全部出入，以设计文档 `docs/specs/2026-12-07-cron-recurrence-design.md` 的「实施期修订」附录（附录 D，R-P1–R-P16）与 `git log` 为准；执行台账见 `.superpowers/sdd/2026-12-07-cron-recurrence/progress.md`（gitignored，在 worktree 里）。
