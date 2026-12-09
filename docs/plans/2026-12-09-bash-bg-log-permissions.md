# bash 后台日志权限收紧 + 修复波真机复验 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把 bash 显式后台日志的目录与文件权限收紧到仅本用户可读写（任务 1），并在真机上补验「bash 长命令转后台」整分支评审修复波的五项行为改动与本次的权限改动（任务 2）。

**Architecture:** 四处创建点各加一个权限参数——每条命令的日志目录 `0o700`、`out.log` / `err.log` `0o600`、日志根目录新建时 `0o700`；Windows 忽略 `mode`、行为不变；已存在的根目录不改权限。真机复验沿用 2026-12-07 / 08 的隔离实例 + mock 模型夹具，另起一个 RUN_DIR，跑在本分支重建后的产物上。

**Tech Stack:** Node `fs`（`mkdirSync` / `openSync` 的 `mode`）；vitest（electron 套件经 `scripts/test.mjs` 跑在 Electron 的 node 模式下）；`momo-acceptance` 夹具（`mock-llm.mjs` / `qa-driver.mjs` / `qa.sh`）。

**Spec:** 无独立设计稿。依据 = 整分支评审 A 的范围外事项⑮（台账 `.superpowers/sdd/2026-12-07-bash-background-tasks/progress.md` 第 353 行「日志文件可能含敏感信息、权限按 umask」）与负责人 2026-12-09 的「所有问题都处理」。上游设计 `docs/specs/2026-12-07-bash-background-tasks-design.md`（§6.3 显式后台、附录 C19–C23 修复波）；本分支的实施期修订追记为该稿附录 C24。

## Global Constraints

- 所有代码注释、文档、说明使用中文；代码标识符保持英文。
- TypeScript strict：禁止 `any`、`@ts-ignore`、`as any`。
- electron 的测试一律 `cd electron && node scripts/test.mjs <文件…>`（不用裸 `vitest` / 裸 `node`）；渲染层 `cd renderer && npx pnpm@9.0.0 vitest run`；全量命令后面什么都不加。
- 测试不得写用户真实库与真实钥匙串：用户数据目录一律经 `electron/src/main/paths.ts` 的解析函数与测试钩子取，不自己拼 `~/.momo-studio`；会触到钥匙串门面的测试先装假实现（`setKeychainImpl(fake)`）；跑重测试前后各核对一次 `~/.momo-studio/state.db-wal` 的修改时间。
- 变异验证：先提交、再变异；每次变异后还原并核对 `git status --short` 只剩预期改动。工作树里有未提交的预期改动时不要用 `git checkout -- <文件>` 还原（会连预期改动一起回退）——先提交，或从副本恢复。
- Conventional Commits（`fix:` / `test:` / `docs:` / `chore:`）；特性 / 修复提交一律不动版本号。
- 隔离实例里不得使用真实 API key，不得触碰负责人的真实用户数据目录与真实钥匙串（钥匙串服务名按实例作用域分域，见 `momo-acceptance` 技能）。
- 主检出 `/Users/stbearangel/dev/AiProject/moo-studio` 对本计划只读：所有改动落在 worktree。
- 不调用 `aoci_maintain` / `aoci_update_entry`（AOCI 由另一个任务维护）。
- 不改 `AGENTS.md` 的 AOCI 区块与「取数清单」长行；`CHANGELOG.md` 里「最终代码 … 上的全量门禁」一句与数字由控制者在最终门禁之后刷新。

## Review Focus

1. umask 很严（如 0077）时旧代码也会碰巧满足「同组 / 其他用户无权限」——两条权限用例都先把 umask 固定成 022 再断言，保证「去掉 `mode` 参数 → 红」（任务 1 步骤 1 的两条用例）。
2. Windows 没有完整的 POSIX 权限位（`stat.mode` 恒按 0666 / 0444 报）——两条权限用例在 win32 跳过，汇总行如实显示 skipped（任务 1 步骤 1）。
3. 权限收紧后同一用户下的读路径不受影响（读日志、清扫、经继承的文件描述符继续写）——现有的读日志 / 清扫 / 继承 fd 用例全部跑通即覆盖（任务 1 步骤 6）。
4. 已存在的日志根目录（0755）不会被改权限——每条命令的目录自身是 0700，根目录可列名但不泄漏内容；写进附录 C24，不加锁。
5. 真机上权限是否真的落成 700 / 600——任务 2 的 R6 用 `stat` 直接量，不只看单测。

---

### Task 1: 日志目录与文件权限收紧（先红后绿）

**Files:**
- Modify: `electron/src/main/agent/tools/shell-background.ts:263`（`fs.mkdirSync(dir)`）、`:300`（`fs.openSync(outPath, 'a')`）、`:303`（`fs.openSync(errPath, 'a')`）
- Modify: `electron/src/main/paths.ts:93`（`resolveBashBgDir` 里的 `fs.mkdirSync`）
- Test: `electron/tests/agent/tools/shell-background.test.ts`、`electron/tests/agent/bash-bg-logs.test.ts`
- Docs: `docs/specs/2026-12-07-bash-background-tasks-design.md`（附录 C 追加 C24）、`AGENTS.md`（架构关键点里 bash 长命令转后台那一条补半句）、`CHANGELOG.md`（「整分支评审修复波」小节末尾追加一条）

**Interfaces:**
- Consumes: 无（沿用文件内既有的 `exec` / `read` / `bgIdOf` 简写与从 `background-tasks` 导入的 `bgLogDir`）。
- Produces: 无新增导出；只是四处创建点的权限位。

- [ ] **Step 1: 写两条红的权限用例**

两个测试文件各加一个平台门控的简写（与文件里既有的 `itDarwin` / `itEacc` 同一写法，放在它们旁边；`bash-bg-logs.test.ts` 里放在 `eaccUnproducible` 旁边）：

```ts
/** POSIX 权限位断言只在有完整权限位的平台上成立（Windows 的 stat.mode 恒按 0666 / 0444 报） */
const itPosix = process.platform === 'win32' ? it.skip : it;
```

`shell-background.test.ts`，加在 `describe('bash 显式后台（run_in_background: true）')` 里、用例「显式后台的 spawn 不建管道：stdio 是文件描述符」之后：

```ts
itPosix('日志目录是 0700、out.log / err.log 是 0600（同组与其他用户不可读）', async () => {
  // umask 很严时旧代码也会碰巧满足——固定成 022 才能分辨有没有传 mode
  const prevUmask = process.umask(0o022);
  try {
    const r = await exec({ command: 'sleep 2', run_in_background: true });
    const dir = bgLogDir(bgIdOf(r));
    expect(fs.statSync(dir).mode & 0o077).toBe(0);
    expect(fs.statSync(path.join(dir, 'out.log')).mode & 0o077).toBe(0);
    expect(fs.statSync(path.join(dir, 'err.log')).mode & 0o077).toBe(0);
    await read(bgIdOf(r), 6000); // 等它结束，不留活进程
  } finally {
    process.umask(prevUmask);
  }
}, 15_000);
```

`bash-bg-logs.test.ts`，加在用例「resolveBashBgDir：落在 <userData>/tmp/bash-bg，目录存在，重复调用同一路径」之后（该文件的 `beforeEach` 已先删掉根目录，所以这里的目录一定由本次调用新建）：

```ts
itPosix('resolveBashBgDir：新建的日志根目录是 0700（同组与其他用户不可进）', () => {
  const prevUmask = process.umask(0o022); // 同上：固定 umask，断言才有牙
  try {
    expect(fs.statSync(resolveBashBgDir()).mode & 0o077).toBe(0);
  } finally {
    process.umask(prevUmask);
  }
});
```

- [ ] **Step 2: 跑两条用例，确认红**

Run: `cd electron && node scripts/test.mjs tests/agent/tools/shell-background.test.ts tests/agent/bash-bg-logs.test.ts`
Expected: 2 failed（各报 `expected 45 to be 0`——0755 的低六位是 0o55 = 45），其余通过。

- [ ] **Step 3: 四处创建点加权限参数，各带一行中文注释说明动机**

- `shell-background.ts:263` → `fs.mkdirSync(dir, { mode: 0o700 })`
- `shell-background.ts:300` → `fs.openSync(outPath, 'a', 0o600)`
- `shell-background.ts:303` → `fs.openSync(errPath, 'a', 0o600)`
- `paths.ts:93` → `fs.mkdirSync(dir, { recursive: true, mode: 0o700 })`

注释写明：日志是 agent 启动的服务的完整输出、可能带连接串 / 令牌，只给本用户；Windows 忽略 `mode`。

- [ ] **Step 4: 跑两条用例，确认绿**

Run: 同步骤 2。Expected: 全部通过（2 条新用例 + 既有 36 条）。

- [ ] **Step 5: 变异证明（先提交代码，再变异）**

先做步骤 8 的第一个提交（代码与测试），然后逐个把四处 `mode` 参数去掉，每次只去一处，各跑对应文件：

| 变异 | 去掉的位置 | 应变红的用例 |
|---|---|---|
| M1 | `shell-background.ts` 的目录 `mode` | 日志目录是 0700…（目录断言） |
| M2 | `shell-background.ts` 的 `out.log` `mode` | 同上（out.log 断言） |
| M3 | `shell-background.ts` 的 `err.log` `mode` | 同上（err.log 断言） |
| M4 | `paths.ts` 的根目录 `mode` | resolveBashBgDir：新建的日志根目录是 0700… |

每次变异后 `git checkout -- <文件>` 还原（此时已提交、工作树没有别的未提交改动），并核对 `git status --short` 为空。红 / 还原 / 绿的原始输出写进报告。

- [ ] **Step 6: 相关文件与静态门禁**

Run: `cd electron && node scripts/test.mjs tests/agent/tools/shell-background.test.ts tests/agent/bash-bg-logs.test.ts tests/agent/tools/shell-tools.test.ts tests/agent/tools/background-tasks.test.ts tests/agent/runtime-loop-guard-bg-read.test.ts tests/sandbox/inherited-fd-log.test.ts`
Expected: 全部通过。
Run: `npx pnpm@9.0.0 typecheck && npx pnpm@9.0.0 lint && cd electron && npx eslint tests/agent/tools/shell-background.test.ts tests/agent/bash-bg-logs.test.ts`
Expected: 三条都是 exit 0（electron 的 lint 不扫 `tests/`，测试文件要手工 eslint）。

- [ ] **Step 7: 文档联动**

- 设计稿附录 C：在 C23 之后追加 **C24**，写明四处权限值、Windows 忽略 `mode`、已存在的根目录不改权限（每条命令的目录自身 0700，根目录可列名不泄漏内容）、动机；并把附录 C 头部与「整分支评审修复波追加」处的 C 范围说明补上 C24（只改范围句，不动既有条目）。设计稿 §6.3 显式后台一节里描述日志落盘的那句后面补半句「目录 0700、文件 0600」。
- `AGENTS.md`：架构关键点里 bash 长命令转后台那一条，在「追加模式打开、文件描述符当 stdio」后插入「（目录 0700、文件 0600，Windows 忽略）」。AOCI 区块与「取数清单」长行一个字都不要动。
- `CHANGELOG.md`：在「### 整分支评审修复波（2026-12-08）」小节的最后一条之后追加一条「**收尾加固（2026-12-09）：后台日志的目录与文件权限收紧**」，带提交号；不改其它小节。

- [ ] **Step 8: 提交**

```bash
git add electron/src/main/agent/tools/shell-background.ts electron/src/main/paths.ts \
  electron/tests/agent/tools/shell-background.test.ts electron/tests/agent/bash-bg-logs.test.ts
git commit -m "fix: bash 显式后台的日志目录与文件收紧为 0700 / 0600（仅本用户可读写）"
git add docs/specs/2026-12-07-bash-background-tasks-design.md AGENTS.md CHANGELOG.md
git commit -m "docs: 后台日志权限收紧追记设计附录 C24、AGENTS.md 要点与研发账本"
```

（两个提交的先后：步骤 5 之前先做第一个〔代码〕提交；文档提交里的 C24 与 CHANGELOG 条目带第一个提交的短号。）

---

### Task 2: 修复波与权限改动的真机复验（隔离实例 + mock 模型）

**Files:**
- Create: `.omo/qa-reports/2026-12-09-bash-bg-fixwave-recheck/`（RUN_DIR：夹具副本、`cmd/`、`evidence/`、`report.md`、`progress.md`）
- Modify（回填）: `.omo/qa-reports/2026-12-09-bash-bg-fixwave-recheck/report.md`；`CHANGELOG.md`「真机验收」小节追加一条；设计稿 §8 追加复验回填一句。

**Interfaces:**
- Consumes: 2026-12-07 / 08 的夹具源 `.omo/qa-reports/2026-12-07-bash-background-tasks/`（`mock-llm.mjs`、`qa-driver.mjs`、`qa.sh`、`selftest.sh`、`fixtures/`、`profile-appdata/`）——**只读取用，原目录一个字不改**；`momo-acceptance` 技能（`.opencode/skills/momo-acceptance/SKILL.md`）；本分支重建后的 `electron/dist` 与 `renderer/dist`。
- Produces: `report.md`（逐条 pass / fail / n-a + 证据编号）、`evidence/`、`cmd/`。

- [ ] **Step 1: 另起 RUN_DIR 并自测夹具**

复制夹具到新 RUN_DIR（`qa.sh` 里的 `RUN_DIR` 改成新路径；`selftest.sh` 同理），先跑 `selftest.sh` 全过再起 App。
Expected: 自测全过；`curl` 得到 mock 的 `/__health`。

- [ ] **Step 2: 起隔离实例**

按 `momo-acceptance` 技能起隔离实例（独立 profile、独立用户数据目录、mock 供应商；CDP 端口避开被占用的默认端口）。开跑前记下真实库 `~/.momo-studio/state.db-wal` 的修改时间。
Expected: 界面可用；模型为 mock；无真实 key。

- [ ] **Step 3: 逐条执行测试点并留证**

| 编号 | 验什么 | 操作 | 判据 |
|---|---|---|---|
| R0 | 冒烟 | 前台短命令 `echo hi` | 返回文本与修复前同形（`exit_code: 0` + `stdout:`） |
| R1 | 修复波①：循环检测的豁免只认合法读取 | 显式后台起 `sleep 40`；先做一次合法等待读取；再连发 3 次 `{ bgId, waitMs: 5000, command: "x" }` | 前两次各返回「command 与 bgId 只能传一个：要读后台命令就只传 bgId」；第 3 次执行前回合被终止（mock 日志 3 次同参调用、界面与数据库只有 2 次执行记录、无终文） |
| R1c | 对照：合法等待读取仍豁免 | 同一条命令连发 4 次相同的带等待读取 | 4 次都执行、回合不被终止 |
| R2 | 修复波②：读日志失败附说明 | 显式后台起持续输出的命令；外部把 `out.log` `chmod 000`；带等待读取（`waitMs: 5000`） | 立即返回（远小于 5 秒）并附「（日志文件读取失败：EACCES，这条命令的后续输出读不到了）」；`chmod 600` 恢复后的下一次读取正常且有新输出 |
| R3 | 修复波③：`process_keep` 文案 | 显式后台起服务并保留；再到点转后台一条命令并保留；调 `process_list` | 显式：文本含「已保留进程组 pgid=」与「——回合结束后继续存活，用完可用 process_kill(port) 关闭；应用重启时自动回收」，不含「用户验收后」；到点转后台：末尾多「这条服务是前台启动或到点转后台的，保留之后不保证长期存活，要长期保留请用 run_in_background: true 重启并重新保留」；`process_list` 说明含「也列出本回合转入后台的命令（编号与状态）」 |
| R4 | 修复波④：结束时长取结束时刻 | 显式后台 `sleep 3; echo done`；读到「已结束（exit_code: 0，运行 Ns）」后等 ≥10 秒再读 | 两次的 Ns 相同；对照：运行中命令的「已运行 Ns」仍在增长 |
| R5 | 修复波⑤：到上限的文案 | 显式后台 `sleep 120`；连发 300 次读取、`waitMs` 依次取 1…300（各不相同，避开同参签名） | 第 301 次返回「已达到这条命令的等待上限，不再读取（累计等待 60 分钟或读取 300 次）。它此刻的状态：运行中（已运行 Ns）」 |
| R5b | 修复波⑤：`run_in_background` 非布尔 | `{ command: "echo x", run_in_background: "true" }` | 返回「参数 "run_in_background" 必须是布尔值」，不启动进程 |
| R6 | 本次：日志权限 | 显式后台起服务并保留；对命令目录、`out.log`、`err.log`、日志根目录各 `stat -f '%Lp'` | 700 / 600 / 600 / 700 |
| R7 | 回归抽查 | 到点转后台 + 读取 + 回合结束回收（日志目录删除）；停止立即杀进程组 | 与 2026-12-08 验收结论一致 |

每条留：`cmd/` 驱动命令与结果、mock 日志（`GET /__log`）、界面快照（a11y，必要时截图）。

- [ ] **Step 4: 收尾与隔离核对**

停实例、停 mock；核对端口全 0、无残留进程、隔离 profile 与产物位置；真实库 `~/.momo-studio/state.db*` 的修改时间与开跑前一致；`git status --short` 干净（RUN_DIR 是 gitignored）。

- [ ] **Step 5: 写报告并回填**

`report.md`：逐条 pass / fail / n-a 与证据编号、未验项与原因（「真实模型会不会自己选对调用形态」在 mock 下恒为 n-a）、收尾核对输出。
回填：`CHANGELOG.md`「真机验收」小节追加一条（修复波五项与权限改动已于 2026-12-09 真机复验，通过数 / 总数）；设计稿 §8 追加同一句。
提交：`docs: 修复波与日志权限改动的真机复验回填`。
