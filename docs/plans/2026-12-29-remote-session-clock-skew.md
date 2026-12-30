# 远端会话时钟偏移校正 · 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 两台主机时钟不一致时，远端会话在主节点上的副本仍按真实先后排序（Windows 双主机实录：从节点快 77.3 秒，直发消息与里程碑被排到更早的镜像行之前）。

**Architecture:** 子节点的 `session.events` 应答带可选字段 `peerNow`（装配完这一页后的对端时钟）；主节点引擎按往返中点估出时钟偏移 `peerOffsetMs`，经 `replicate` 的选项下传；复制器把镜像行的 `created_at` 换算到本机时间帧，带偏移时单调钳制的游标只取镜像行。本节点自己写的行（直发消息、里程碑）的排序键一字不动；对端不带 `peerNow` 时行为与修订前逐字相同。

**Tech Stack:** TypeScript strict（electron 主进程，CommonJS）；vitest（electron 一律 `cd electron && node scripts/test.mjs <文件>`）；SQLite（better-sqlite3，经 Electron 二进制跑）。

**Spec:** `docs/specs/2026-12-25-remote-session-parity-design.md` 附录 C（C.3 修订、C.5 已知限制、C.6 回归锁）。

## Global Constraints

- 全部代码注释与文档使用中文；代码标识符保持英文。
- TypeScript strict：禁止 `any`、`@ts-ignore`、`as any`；`no-explicit-any: error` 已启用。
- 本分支基线 `origin/main@55b1a677` 把 `momo-hub-protocol` 的 pin 升到了 `v0.7.8`（协议 1.15.0）：**动手前先在仓库根 `npx pnpm@9.0.0 install`**；跑全量前先 `cd electron && npx pnpm@9.0.0 build` 重建 `electron/dist`。
- electron 的测试不要用裸 `vitest` / 裸 `node`；全量 = `cd electron && node scripts/test.mjs`（后面什么都不加）。
- 不新增迁移、表、列；不改任务 / run / 人工请求的写路径；`fitEventsPage` 的返回对象形状不变（元素同一性测试要继续绿）。
- 不得引入静态导入环（`electron/tests/scripts/import-cycle-lock.test.ts` 把门）。
- Conventional Commits：`fix(hub): …` / `test(hub): …` / `test(storage): …` / `docs: …`；每个任务一个或少量提交。
- 写测试与 mock 的保真度守 `.opencode/skills/momo-test-rules`（动手前加载）。

## Review Focus

1. `peerNow` 是浮点 / 字符串 / 负数 / 超出安全整数 → 解析器丢弃该字段、页不判畸形、引擎传 `undefined`、复制器走旧规则（Task 2 的两条测试）。
2. 对端时钟回拨或往返抖动让换算时间不大于镜像行游标 → 落成「游标 + 1」，同一轮严格递增（Task 1「镜像行游标兜单调」）。
3. 主节点自己写的 owner 行遇到带 `peerNow` 的同 id 头 → 不被改写、不被换算、不算 touched（Task 1「主节点自己的 owner 行」）。
4. 首次同步 + 偏移 + 本机已有更晚的里程碑行 → 不钳制，按换算时间落在真实位置（Task 1「首次同步」）。
5. 既有夹具补新端口后行为不变：回环与引擎端口测试（Task 1 步骤 6、Task 4 全量）。

---

### Task 1: 复制器换算与镜像行游标

**Files:**
- Modify: `electron/src/main/hub/remote-session-replicator.ts`（`ReplicatorPorts` 加端口、`ReplicateOptions` 加选项、时间规则）
- Modify: `electron/src/main/storage/messages/repo.ts`（`maxMessageCreatedAt` 旁新增函数）
- Modify: `electron/src/main/hub/remote-session-engine-ports.ts`（生产端口接线）
- Test: `electron/tests/hub/remote-session-replicator.test.ts`、`electron/tests/storage/messages/insert-message-remote.test.ts`、`electron/tests/hub/remote-session-loopback.test.ts`（内存仓库补端口）、`electron/tests/hub/remote-session-engine-ports.test.ts`（生产端口）

**Interfaces:**
- Produces: `ReplicateOptions { firstSync: boolean; peerOffsetMs?: number }`
- Produces: `ReplicatorPorts.maxReplicatedCreatedAt(sessionId: string): number | null`
- Produces: `storage/messages/repo.ts` 的 `export function maxReplicatedMessageCreatedAt(sessionId: string): number | null`（该会话 `source = 'hub'` 的行的最大 `created_at`，没有则 `null`）

- [ ] **Step 1: 写失败的测试**（`remote-session-replicator.test.ts` 新增 `describe('时钟偏移校正（设计附录 C）')`，沿用文件里的内存端口夹具；常量 `SKEW = 77_307`，`A = 1_000_000` 作本机基准毫秒）
  - 「对端快 77307 ms · 首次同步」：会话里先放一条本机里程碑行 `createdAt = A + 69_000`；`firstSync: true, peerOffsetMs: SKEW` 投一页，三个终态头的 `createdAt` 分别为 `A + SKEW`（任务启动）、`A + SKEW`（回复）、`A + 93_000 + SKEW`（验收通过）。断言三行落库的 `createdAt` 依次是 `A`、`A`、`A + 93_000`，且 `A < A + 69_000 < A + 93_000`（里程碑落在回复与验收之间）。
  - 「对端快 · 非首次同步 · 两条直发之间的回复各归其位」：会话里先放本机 owner 行 `5_000_000` 与 `5_040_000`、一条旧的镜像行 `4_000_000`；`firstSync: false, peerOffsetMs: SKEW` 投两个头 `5_001_000 + SKEW`、`5_052_000 + SKEW`。断言落库 `5_001_000` 与 `5_052_000`，且 `5_000_000 < 5_001_000 < 5_040_000 < 5_052_000`。
  - 「在途回复落在第二条用户消息之前」：本机 owner 行 `6_000_000`、`6_001_000`，镜像行最大 `5_000_000`；`firstSync: false, peerOffsetMs: SKEW` 投头 `6_000_500 + SKEW`。断言落库 `6_000_500`（旧规则会钳成 `6_001_001`）。
  - 「对端慢 5000 ms」：本机 owner 行 `7_000_000`，镜像行最大 `6_000_000`；`peerOffsetMs: -5_000`，头 `7_002_000 - 5_000`。断言落库 `7_007_000`，大于 `7_000_000`。
  - 「对端时钟回拨 → 镜像行游标兜单调」：镜像行最大 `8_100_000`（本机另有 `source:'local'` 行 `9_000_000`，证明游标不看本地行）；`peerOffsetMs: 0`，一页两个头（按头时间升序）`8_050_000`、`8_060_000`。断言落库 `8_100_001` 与 `8_100_002`。
  - 「不带 peerOffsetMs → 旧规则逐字不变」：输入同「在途回复」但不传 `peerOffsetMs`。断言落库 `6_001_001`。
  - 「主节点自己的 owner 行不被换算」：本机已有 owner 行 `9_000_000`（`source:'local'`）；`peerOffsetMs: SKEW` 投同 id、`source:'hub'`、`createdAt = 9_077_307` 的头。断言该行 `createdAt` 仍是 `9_000_000`、`touchedMessageIds` 不含它。
  - `insert-message-remote.test.ts` 的 `maxMessageCreatedAt` 组旁新增 `maxReplicatedMessageCreatedAt`：同一会话放 `source:'hub'` 行 `created_at = 3000`、`source:'local'` 行 `9000` → 返回 `3000`；只有本地行 → `null`。
- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/hub/remote-session-replicator.test.ts tests/storage/messages/insert-message-remote.test.ts`
Expected: FAIL（新端口 / 新选项不存在，换算与游标断言红）

- [ ] **Step 3: 实现**
  - `repo.ts`：`maxReplicatedMessageCreatedAt`（`SELECT MAX(created_at) FROM messages WHERE session_id = ? AND source = 'hub'`）。
  - `remote-session-replicator.ts`：
    - `ReplicateOptions` 加 `peerOffsetMs?: number`，`ReplicatorPorts` 加 `maxReplicatedCreatedAt`。
    - 游标起点：`firstSync` → `0`；带 `peerOffsetMs` → `ports.maxReplicatedCreatedAt(binding.sessionId) ?? 0`；否则 → `ports.maxMessageCreatedAt(binding.sessionId) ?? 0`（旧规则）。
    - 每个头的本机时间 = `head.createdAt - (opts.peerOffsetMs ?? 0)`；`firstSync` 直接用它，否则 `> cursor ? 它 : cursor + 1`，非首次同步后 `cursor = createdAt`（既有写法）。
    - 「主节点自己写的 owner 行」分支不变（在换算之前就 `continue`）。
  - `remote-session-engine-ports.ts`：`replicate` 把 `opts` 原样传给 `replicateEvents`，端口表加 `maxReplicatedCreatedAt: maxReplicatedMessageCreatedAt`。
- [ ] **Step 4: 跑测试确认通过**

Run: 同 Step 2，再加 `tests/hub/remote-session-loopback.test.ts tests/hub/remote-session-engine-ports.test.ts`
Expected: PASS（回环与端口夹具要补 `maxReplicatedCreatedAt`——内存仓库按 `source === 'hub'` 求最大；端口测试加一条「生产端口 `maxReplicatedCreatedAt` 只看 hub 行」）

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/hub/remote-session-replicator.ts electron/src/main/storage/messages/repo.ts electron/src/main/hub/remote-session-engine-ports.ts electron/tests/hub/remote-session-replicator.test.ts electron/tests/storage/messages/insert-message-remote.test.ts electron/tests/hub/remote-session-loopback.test.ts electron/tests/hub/remote-session-engine-ports.test.ts
git commit -m "fix(hub): 远端会话复制器按时钟偏移换算镜像行时间，带偏移时单调钳制只看镜像行（设计附录 C）"
```

### Task 2: 引擎测往返、解析器带出 peerNow

**Files:**
- Modify: `electron/src/main/hub/session-wire.ts`（`SessionEventsRes` 加可选字段；`parseSessionEventsResponse` 带出）
- Modify: `electron/src/main/hub/remote-session-engine.ts`（`RemoteSessionEnginePorts.replicate` 的选项类型；`runSyncRound` 里量 `t0` / `t1`、算偏移、下传）
- Test: `electron/tests/hub/session-events-parse.test.ts`、`electron/tests/hub/remote-session-engine.test.ts`

**Interfaces:**
- Consumes: Task 1 的 `ReplicateOptions.peerOffsetMs?: number`
- Produces: `SessionEventsRes.peerNow?: number`
- Produces: `peerOffsetMs = page.peerNow - Math.round((t0 + t1) / 2)`，`t0` / `t1` 取自 `ports.now()`，只包住 `ports.hubRequest(SESSION_RPC.events, …)` 这一次调用；`page.peerNow` 不是 `undefined` 时才算，否则 `peerOffsetMs` 为 `undefined`

- [ ] **Step 1: 写失败的测试**
  - `session-events-parse.test.ts`：
    - 「peerNow 是安全整数 → 带出」：合法页加 `peerNow: 1_700_000_000_000` → `page.peerNow` 等于它。
    - 「peerNow 是浮点 / 字符串 / 负数 / 超出安全整数 → 丢弃且不判畸形」：四种输入各自 `ok: true` 且 `'peerNow' in page` 为假。
  - `remote-session-engine.test.ts`（沿用文件里的假端口夹具；`now` 用脚本数组）：
    - 「replicate 收到的 peerOffsetMs 恰等于 peerNow − 往返中点」：`now()` 依次返回 `t0 = 5_000`、`t1 = 5_400`（本轮只用这两次），`hubRequest` 的应答带 `peerNow: 82_707` → `replicate` 的第三个参数 `{ firstSync: …, peerOffsetMs: 77_307 }`。
    - 「应答不带 peerNow → peerOffsetMs 为 undefined」。
    - 「t0 / t1 只包住 hubRequest」：断言本轮 `now()` 恰被调两次（请求前、成功后），失败轮（`hubRequest` 抛）不调第二次。
- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/hub/session-events-parse.test.ts tests/hub/remote-session-engine.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现**
  - `session-wire.ts`：`SessionEventsRes` 加 `/** 子节点装配完这一页后的时钟（毫秒整数）；旧子节点不带 */ peerNow?: number`；`parseSessionEventsResponse` 在既有形状校验全部通过后，`Number.isSafeInteger(candidate.peerNow) && candidate.peerNow >= 0` 才带出，其余静默丢弃。
  - `remote-session-engine.ts`：`replicate` 的选项类型扩成 `{ firstSync: boolean; peerOffsetMs?: number }`；`runSyncRound` 的请求前 `const t0 = ports.now()`、应答成功且绑定核对通过后 `const t1 = ports.now()`，解析成功后 `peerOffsetMs = page.peerNow === undefined ? undefined : page.peerNow - Math.round((t0 + t1) / 2)`，随 `ports.replicate(binding, page, { firstSync, peerOffsetMs })` 下传。
- [ ] **Step 4: 跑测试确认通过**

Run: 同 Step 2
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/hub/session-wire.ts electron/src/main/hub/remote-session-engine.ts electron/tests/hub/session-events-parse.test.ts electron/tests/hub/remote-session-engine.test.ts
git commit -m "fix(hub): 引擎按 session.events 往返中点估对端时钟偏移并下传复制器；应答的可选字段 peerNow 经解析器带出"
```

### Task 3: 子节点应答带 peerNow

**Files:**
- Modify: `electron/src/main/hub/session-server.ts`（`SESSION_RPC.events` 分支的返回对象）
- Test: `electron/tests/hub/session-server.test.ts`

**Interfaces:**
- Produces: `session.events` 成功应答 = `{ ...fitEventsPage(…), peerNow: Date.now() }`；`fitEventsPage` 本身不改。

- [ ] **Step 1: 写失败的测试**：`session-server.test.ts` 新增「events 应答带 peerNow，且不小于页内任何头的 createdAt」——用 `vi.setSystemTime` 把时钟钉在 `T`，页内头 `createdAt ≤ T`，断言 `res.peerNow === T` 且 `res.peerNow >= Math.max(...res.messages.map(h => h.createdAt))`。
- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/hub/session-server.test.ts tests/hub/session-page-budget.test.ts`
Expected: 新用例 FAIL；`session-page-budget` 全绿（未改）

- [ ] **Step 3: 实现**：`session-server.ts` 在 `fitEventsPage` 之后、`onEventCapped` 对账之前不动页，返回时 `{ ...fitted, peerNow: Date.now() }`。
- [ ] **Step 4: 跑测试确认通过**

Run: 同 Step 2
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/hub/session-server.ts electron/tests/hub/session-server.test.ts
git commit -m "fix(hub): 子节点 session.events 应答带 peerNow（装配完这一页后的对端时钟）"
```

### Task 4: 文档、矩阵与全量门禁（控制者）

**Files:**
- Modify: `AGENTS.md`（项目概述一条、架构关键点「远端会话」条补一句、常见陷阱一行）、`CHANGELOG.md`
- Create: `.omo/feature-matrices/2026-12-29-remote-session-clock-skew.md`（gitignored）
- Modify: hub 仓 `src/session.ts` 的 `SessionEventsRes` 类型加 `peerNow?: number` 注释（hub 不读它；单独提交，随合并一起推）

- [ ] 文档回填；`npx pnpm@9.0.0 install` → `cd electron && npx pnpm@9.0.0 build` → 全量 `node scripts/test.mjs`、`cd renderer && npx pnpm@9.0.0 vitest run`、`npx pnpm@9.0.0 typecheck`、`npx pnpm@9.0.0 lint`；改动 / 新增的 electron 测试文件手工 eslint；导入环锁；真实库 `immutable` 只读核对前后一致。
- [ ] 变异自证：把 `peerOffsetMs ?? 0` 改回 `0` → Task 1 的换算用例全红、其余绿；改回。

### Task 5: 隔离实例双节点验收（控制者，`momo-acceptance`）

- [ ] 时钟差代理：在主节点实例与 hub 之间放一个本地 WS 代理，把 `session.events` 应答里的 `messages[].createdAt` 与 `peerNow` 同加 77_307 ms（只改应答、不改请求）。
- [ ] 先在未修复的构建上复现（里程碑与直发消息排到更早的镜像行之前），再在修复后的构建上验正：首次同步后里程碑落在任务启动与验收之间；直发两条、回复各归其位；DB 口径与界面截图各一组；报告落 `.omo/qa-reports/2026-12-29-remote-session-clock-skew/`。

---

## 执行期核对

- **任务书数值笔误三处（实现者按断言取值，与附录 C 原意一致）**：Task 1「对端慢」的头值应为 `7_002_000`（不是「`7_002_000 - 5_000`」）、「旧规则逐字不变」的头值应为不带偏移的 `6_000_500`（不是「输入同在途回复」）；Task 2 的期望偏移按公式是 `77_507`（`t0=5_000、t1=5_400` 的中点是 5_200），不是 `77_307`。
- **评审 Minor 的处置**：Task 1 的 `peerOffsetMs` 契约注释（有限整数毫秒）与跨两次复制调用的单调锁 → 补做 `f79a7dab`；Task 2 的 `peerNow: 0` 下界锁、两处「看键在不在」注释改准、引擎侧畸形字段组合用例 → 补做 `2415ff9e`；Task 3 的取值时机锁（读页途中拨时钟）、假定时器还原成对、键全集用例内联类型 → 补做 `87591117`。
- **整分支终审（With fixes）的修复波**（`8a2fa660` / `5bcacb8a` / `e964bdab`）：回环首同步用例的毫秒抖动偶红（本分支引入）→ 时钟钉死 + 补非零偏移端到端用例；渲染层 `lastMessageAt` 取 `max`；解析器一致性闸（页内有头晚于 `peerNow` 即丢弃）；`now()` 与 `hubRequest` 的调用顺序锁。
- **Task 5 验收**（2026-12-30）：pass 8 / 总 9——R1 未修复构建三个点全部复现乱序；R2 修复后构建 S1 / S2 / S4 通过，**S3 按任务书参数 fail**（代理延迟 1500 ms → 中点估计偏晚 750 ms > 任务书设的 615 ms 间隔，落在附录 C.5 的残差界限内——任务书参数与设计界限矛盾，非产品缺陷），加测 S3x（间隔 1100 ms）通过。Ruling: S3 判为任务书缺陷（D1，P3）而非产品缺陷，设计不变 — 真实部署里往返是毫秒到几百毫秒级、用户连发间隔通常以秒计 — 代价：往返耗时接近用户连发间隔时在途回复仍可能排错（已在 C.5）。
- **门禁**：build / typecheck / lint 退 0；electron 全量在 `93e9b675` 上 860 文件通过 / 3 文件 20 用例为平台条件跳过（863 文件 / 11030 用例）、11010 用例通过、零失败〔其中 `session-wire-sync` 的 4 条随 pin v0.7.8 不再跳过、通过〕；其后 `8fe91534` 只动解析器的一个别名与一个测试文件（定向复跑 3 文件 / 255 用例通过，变异自证两把锁有牙）；renderer 338 文件 / 5775 用例全绿〔首遍在负载下有 1 条 `CopyButton` 2 秒定时器的既有未处理偶发——两个文件本分支零改动，单跑 3/3 无错、安静复跑全量退出 0〕；改动的 8 个 electron 测试文件手工 eslint 0；导入环锁 18/18（基线不变）；真实库只读核对前后一致。另：origin/main（alpha.110）上 `tests/hub/protocol-pin.test.ts` 仍钉 0.7.7 / 1.14.0、全量必红（升 pin 时漏改）——本分支顺手对齐（`93e9b675`，期望值 0.7.8 / 1.15.0 + 新增 1.15.0 面用例）
