# 周期硬超时顺延·收尾小批次实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 顺延可见性（cycle_deferred system 行）+ 日志字段改名 + 两条行为锁——defer spec 附录 B 的五项统一处置。

**Architecture:** 生产改动全部落在 `armCycleHardTimeout` 的 defer 分支（提一个 fail-soft 落行辅助函数 + 日志字段改名）；行为锁两条纯测试。渲染零改动（`SystemEventCard` 既有通道）。spec：`docs/specs/2026-12-13-cycle-hard-timeout-defer-design.md` 附录 B。

**Tech Stack:** Electron 主进程 TypeScript、vitest fake timers、既有 `insertMessage` / `pushCycleRow`。

**Spec:** `docs/specs/2026-12-13-cycle-hard-timeout-defer-design.md`（§核心规则 + 附录 B）

## Global Constraints

- 中文注释；TypeScript strict；Conventional Commits **单类型单提交**（附录 B 第 4 项的纪律落地）
- electron 测试经 `node scripts/test.mjs`；分支 `fix/cycle-defer-followups` 自 `main@5da4fd48` 切出
- **版本号不动**（fix 口径，alpha.97 保持）
- 行为锁落地即绿 → 必须按 momo-test-rules 做变异证明（改生产 → 红 → `git checkout -- <生产文件>` 还原 → 核对 `git status --porcelain` 无残留）
- 全量门禁时 dev 后台实例在跑：已知偶红用例（`runtime-loop-guard-bg-read`「带等待的读取连续 4 次」）若红，按既有判别（单跑 / 安静机器复验），不为它改测试

## Review Focus

1. **defer 行落库但推送缺失**——用户 live 会话看不到提示（切回才见）→ Task 1 测试断言 `pushCycleRow` 被调（partial mock 记录）
2. **行落库失败炸回调**——顺延主链路被可见性附属物阻断 → Task 1 错误路径用例（mock `insertMessage` 抛错 → 顺延照旧 + warn）
3. **eventType 拼写漂移**——写侧 `cycle_deferred` 与读侧渲染（`SystemEventCard` 不认 type 只认 sender——零依赖，但未来读侧若加判定须同串）→ Task 1 断言 eventType 精确值
4. **catch 兜底分支（读库失败顺延）也落行**——读库已失败，落行大概率也失败 → 设计裁定：catch 分支不落行（warn 已留痕），实现时不得在 catch 里再调落行
5. **多轮顺延行堆积**——每次 defer 一行是设计决定（诚实时间线），不是泄漏；不设去重 / 限频

---

### Task 1: 顺延可见性行 + 日志字段改名（生产 + RED→GREEN 测试）

**Files:**
- Modify: `electron/src/main/agent/cycle-lifecycle.ts`（defer 分支 + 新辅助函数 + import `insertMessage` / `pushCycleRow`）
- Test: `electron/tests/agent/cycle-lifecycle.test.ts`（③-D6 / ③-D7 新用例 + 扩既有 cycle-state partial mock + 新增 messages-repo partial mock）

**Interfaces:**
- Consumes: `insertMessage(input): MessageRow`（storage/messages/repo，既有）、`pushCycleRow(row: MessageRow): void`（cycle-state，fire-safe 既有）
- Produces: 模块内私有 `insertCycleDeferRow(sessionId: string, cycleNo: number, inFlightCount: number): void`（fail-soft，不导出）

- [ ] **Step 1: 扩 / 增两个 partial mock（透传为默认）**

既有 cycle-state mock（cycleTaskIds 故障开关）加 `pushCycleRow` 记录 spy；新增 messages-repo partial mock（insertMessage 故障开关，同款 hoisted 模式）：

```typescript
// ③-D6：pushCycleRow 记录 spy（透传真实实现——只观察不改行为）
const { cycleTaskIdsFailState, cycleRowPushLog } = vi.hoisted(() => ({
  cycleTaskIdsFailState: { armed: false },
  cycleRowPushLog: [] as Array<{ sessionId: string; eventType: string }>,
}));
// cycle-state 的 vi.mock 返回对象里追加：
    pushCycleRow: (row: Parameters<typeof actual.pushCycleRow>[0]): void => {
      cycleRowPushLog.push({ sessionId: row.sessionId, eventType: row.eventType });
      actual.pushCycleRow(row);
    },
// 新增（③-D7）：
const { insertMessageFailState } = vi.hoisted(() => ({ insertMessageFailState: { armed: false } }));
vi.mock('../../src/main/storage/messages/repo', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/storage/messages/repo')>();
  return {
    ...actual,
    insertMessage: (...args: Parameters<typeof actual.insertMessage>): ReturnType<typeof actual.insertMessage> => {
      if (insertMessageFailState.armed) throw new Error('模拟落行失败');
      return actual.insertMessage(...args);
    },
  };
});
```

`beforeEach` 里清 `cycleRowPushLog.length = 0`（与既有 reset 同处）。

- [ ] **Step 2: 写 ③-D6 / ③-D7 失败测试**

```typescript
it('③-D6 顺延落可见性行：cycle_deferred system 行 + pushCycleRow 推送 + 日志字段 expiredTimeoutMin', async () => {
  const infoSpy = vi.spyOn(logger, 'info');
  await setupCycle();
  await vi.advanceTimersByTimeAsync(60 * 60_000 + 1);
  // 行落库：sender / eventType / body 三断言（body ≤80 字符——SystemEventCard 完整显示）
  const rows = listMessagesBySession(sessChatId).filter((m) => m.eventType === 'cycle_deferred');
  expect(rows).toHaveLength(1);
  expect(rows[0]!.sender).toBe('system');
  expect(rows[0]!.body).toContain('【周期顺延】');
  expect(rows[0]!.body).toContain('周期 #1');
  expect(rows[0]!.body).toContain('2 条链在途');
  // 实时推送（live 会话可见性的交付面）
  expect(cycleRowPushLog).toContainEqual({ sessionId: sessChatId, eventType: 'cycle_deferred' });
  // 日志字段改名：记的是刚到期的旧窗口值
  expect(infoSpy).toHaveBeenCalledWith(
    expect.stringContaining('顺延'),
    expect.objectContaining({ sessionId: sessChatId, cycleNo: 1, inFlightCount: 2, expiredTimeoutMin: 60 }),
  );
  expect(hasOpenCycle(sessChatId).open).toBe(true); // 顺延主链路不受可见性附属物影响
});

it('③-D7 顺延提示行落库失败 → fail-soft：顺延照旧、warn 留痕（不中断不重试）', async () => {
  insertMessageFailState.armed = true;
  const warnSpy = vi.spyOn(logger, 'warn');
  try {
    await setupCycle();
    await vi.advanceTimersByTimeAsync(60 * 60_000 + 1);
    expect(hasOpenCycle(sessChatId).open).toBe(true); // 顺延照旧
    expect(dispatchRegistry.get('T-cyc-a')?.status).toBe('in_flight');
    expect(__cycleHardTimersForTest().map((t) => t.sessionId)).toEqual([sessChatId]); // 重挂照旧
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('顺延提示行落库失败'),
      expect.objectContaining({ sessionId: sessChatId, cycleNo: 1 }),
    );
  } finally {
    insertMessageFailState.armed = false;
  }
});
```

需补 import `listMessagesBySession`（storage/messages/repo——注意：文件顶部已 partial mock 该模块，import 的 `listMessagesBySession` 经 mock 透传真实实现，armed 只影响 `insertMessage`）。

- [ ] **Step 3: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/agent/cycle-lifecycle.test.ts`
Expected: FAIL——③-D6 无 `cycle_deferred` 行 / 无 expiredTimeoutMin 字段；③-D7 warn 未发生（现行无落行代码，落库失败无从谈起——`warnSpy` 断言红）

- [ ] **Step 4: 实现**

`cycle-lifecycle.ts`：import 追加 `pushCycleRow`（cycle-state import 行）与 `insertMessage`（`../storage/messages/repo`）。defer 分支改：

```typescript
if (inFlightCount > 0) {
  // 可见性行（spec 附录 B 第 5 项）：cycle_deferred system 行 + 实时推送——
  // SystemEventCard 既有通道零 renderer 改动；fail-soft 不中断顺延
  insertCycleDeferRow(sessionId, cycleNo, inFlightCount);
  logger.info('周期硬超时顺延（周期内仍有在途链，活着不砍）', {
    sessionId, cycleNo, inFlightCount,
    expiredTimeoutMin: min, // 刚到期的旧窗口值（重挂现读设置，新窗口可能已变）
  });
  armCycleHardTimeout(sessionId, cycleNo, fire);
  return;
}
```

模块内（armCycleHardTimeout 附近）新增私有函数：

```typescript
/** 顺延提示行落库 + 推送（spec 附录 B 第 5 项）；fail-soft——可见性附属物不得中断顺延主链路 */
function insertCycleDeferRow(sessionId: string, cycleNo: number, inFlightCount: number): void {
  try {
    const row = insertMessage({
      sessionId,
      sender: 'system',
      eventType: 'cycle_deferred',
      body: `【周期顺延】周期 #${cycleNo} 到点时仍有 ${inFlightCount} 条链在途，已顺延重挂看门狗——链完工后自然闭合`,
    });
    pushCycleRow(row);
  } catch (err) {
    logger.warn('周期顺延提示行落库失败（不影响顺延主链路）', { sessionId, cycleNo, error: ... });
  }
}
```

**catch 兜底分支（读库失败保守顺延）不落行**（Review Focus 4：读库已失败，落行大概率同败——warn 已留痕）。

- [ ] **Step 5: 跑测试确认通过**

Run: `cd electron && node scripts/test.mjs tests/agent/cycle-lifecycle.test.ts`
Expected: PASS 全文件（含既有 24 条零破坏——D1 断言 objectContaining 不检旧字段名）

- [ ] **Step 6: Commit（单类型）**

```bash
git add electron/src/main/agent/cycle-lifecycle.ts electron/tests/agent/cycle-lifecycle.test.ts
git commit -m "feat: 顺延可见性——cycle_deferred system 行落库推送（SystemEventCard 零改动渲染）+ 日志字段改名 expiredTimeoutMin（spec 附录 B）"
```

---

### Task 2: 两条行为锁（落地即绿 → 变异证明）

**Files:**
- Test: `electron/tests/agent/cycle-lifecycle.test.ts`（③-D8 / ③-D9）

**Interfaces:**
- Consumes: Task 1 后的生产行为（重挂现读设置、endCycle disarm）
- Produces: 无

- [ ] **Step 1: 写 ③-D8 / ③-D9（预期落地即绿——机制已在）**

```typescript
it('③-D8 顺延重挂窗口随设置正向变化：窗口内 60→30，第二跳恰在 30min（行为锁）', async () => {
  const infoSpy = vi.spyOn(logger, 'info');
  const deferCount = (): number => infoSpy.mock.calls.filter((c) => String(c[0]).includes('顺延')).length;
  await setupCycle();
  updateGlobalSettings({ cycleHardTimeoutMin: 30 });
  await vi.advanceTimersByTimeAsync(60 * 60_000 + 1); // 第一跳（旧窗口 60 到期）→ 顺延 #1（重挂读 30）
  expect(deferCount()).toBe(1);
  await vi.advanceTimersByTimeAsync(30 * 60_000 - 1); // 新窗口 30min−1ms：无第二跳
  expect(deferCount()).toBe(1);
  await vi.advanceTimersByTimeAsync(1); // +1ms：第二跳 → 顺延 #2
  expect(deferCount()).toBe(2);
  expect(hasOpenCycle(sessChatId).open).toBe(true); // 链恒在途：两轮顺延未闭合
});

it('③-D9 顺延后链落定 + natural 闭合先于下一跳：重挂定时器被 disarm、无迟到触发', async () => {
  const { svc, pm } = await setupCycle();
  await vi.advanceTimersByTimeAsync(60 * 60_000 + 1); // 顺延 #1 → 重挂在位
  expect(__cycleHardTimersForTest().map((t) => t.sessionId)).toEqual([sessChatId]); // 前提自证
  dispatchRegistry.settle('T-cyc-a', 'completed', '测试落定');
  dispatchRegistry.settle('T-cyc-b', 'completed', '测试落定');
  expect(svc.endCycle(sessChatId, 'natural').status).toBe('closed');
  expect(__cycleHardTimersForTest()).toEqual([]); // 闭合 disarm 掉重挂定时器
  await vi.advanceTimersByTimeAsync(60 * 60_000 + 1_000); // 推进过下一跳点
  expect(hasOpenCycle(sessChatId).open).toBe(false); // 周期保持 closed
  expect(pm.steer).not.toHaveBeenCalled(); // 无 timeout 补发注入（迟到定时器也过不了 cycleNo 复核）
});
```

Run: `cd electron && node scripts/test.mjs tests/agent/cycle-lifecycle.test.ts` → 预期 PASS（落地即绿 = 行为锁属性，下一步变异证明）

- [ ] **Step 2: 变异证明（momo-test-rules：每种变异恰好让目标用例红）**

- 变异 A（D8 的牙）：`armCycleHardTimeout` 里 `const min = resolveCycleHardTimeoutMin();` 临时改 `const min = 60;`（重挂不再现读）→ 跑测试：**③-D8 红**（第二跳仍在 60min 处，count 不增）+ D4 也红（0 不再生效）——D8/D4 双证。`git checkout -- electron/src/main/agent/cycle-lifecycle.ts` 还原。
- 变异 B（D9 的牙）：`endCycle` 顶部 `disarmCycleHardTimeout(sessionId, cycleNo);` 注释掉 → 跑测试：**③-D9 红**（timers 表非空——闭合并未取消重挂定时器）。还原。
- 每次还原后 `git status --porcelain` 核对无变异残留。两次变异的 RED 输出与还原后 GREEN 记入实现报告 / 台账。

- [ ] **Step 3: Commit**

```bash
git add electron/tests/agent/cycle-lifecycle.test.ts
git commit -m "test: 顺延行为锁——重挂窗口随设置正向变化（③-D8）+ natural 闭合先于下一跳的 disarm 组合（③-D9），含变异证明"
```

---

### Task 3: 全量门禁 + 文档收口 + 合并

**Files:**
- Modify: `docs/specs/2026-12-13-cycle-hard-timeout-defer-design.md`（附录 B 状态）
- Modify: `AGENTS.md`（研发条目补收尾批次一句）

- [ ] **Step 1: 全量门禁（两 workspace 依次）**

`cd electron && node scripts/test.mjs`（基线 766 文件 / 8741 用例 + 2 新增 → 8743；已知偶红用例若红按 Global Constraints 判别，必要时停 dev 安静机器复验）；`cd renderer && npx pnpm@9.0.0 vitest run`（307 文件 / 4828 用例持平——零 renderer 改动）；`npx pnpm@9.0.0 typecheck`；`npx pnpm@9.0.0 lint`。

- [ ] **Step 2: 文档收口**

- defer spec 附录 B 末尾加一行：`（已实施：分支 fix/cycle-defer-followups，2026-12-13 合入）`
- AGENTS.md 周期硬超时顺延研发条目末尾追加一句：收尾小批次（可见性行 `cycle_deferred` / 日志字段改名 / 两条行为锁；commit 单类型纪律落地；版本号不动）。

- [ ] **Step 3: Commit + 合并 + 推送**

```bash
git add docs/specs/2026-12-13-cycle-hard-timeout-defer-design.md AGENTS.md
git commit -m "docs: 顺延收尾小批次收口——spec 附录 B 状态 + AGENTS 补注"
git checkout main && git merge --no-ff fix/cycle-defer-followups && git push origin main
```

---

## 自查记录

- **Spec 覆盖**：附录 B 五项——第 1 项（Task 1 改名 + D6 字段断言）、第 2 项（D8）、第 3 项（D9）、第 4 项（零代码动作，纪律写入 Global Constraints 与 spec）、第 5 项（Task 1 落行 + 推送 + fail-soft D7 + Review Focus 1/3/4/5 全落位）✓
- **落地即绿的处置**：D8/D9 按 momo-test-rules 变异证明（两种形态各异的生产变异、各自恰好红目标用例、每次还原核对）✓
- **类型一致**：`insertMessage` / `pushCycleRow` / `listMessagesBySession` 签名均经源码核实 ✓
- **比例**：两刀生产改动（落行辅助 + 字段改名）+ 四条测试 + 门禁收口 ✓
