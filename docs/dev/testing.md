# 测试运行方式与用户数据隔离

本文回答两个问题：electron / renderer 两套测试怎么跑；测试为什么、以及怎样保证不会写进用户真实的 `~/.momo-studio`。测试文件放在哪里、全量跑完要检查什么（孤儿进程、池配置），见 `AGENTS.md`「单元测试文件存放规范」与「常见陷阱」，本文不重复。

## 两条命令线

| workspace | 命令 | 说明 |
|---|---|---|
| electron | `node scripts/test.mjs`（仓库惯例经 pnpm：`npx pnpm@9.0.0 --filter momo-studio-electron test`） | 包装脚本以 `ELECTRON_RUN_AS_NODE=1` 把 vitest 跑在 **Electron 二进制的 node 模式**（`electron/scripts/test.mjs`）——better-sqlite3 / keytar 的 native binding 与 GUI、打包共用同一 Electron ABI，不再在 Node / Electron 之间来回 rebuild（2026-11-13 ABI 统一） |
| renderer | `cd renderer && npx pnpm@9.0.0 vitest run` | 直接跑 vitest，不经过 Electron |

根 `npx pnpm@9.0.0 test` 会把两个 workspace 都跑一遍；类型检查先于测试：`npx pnpm@9.0.0 typecheck`。

## electron 的双 project 与全局 setup

`electron/vitest.config.ts` 内联两个 project（vitest 3 projects，替代 1.x 的 `poolMatchGlobs`——后者在 run 模式从未生效）：

- **`agent-threads`**（历史名，`tests/agent/**`）与 **`main-forks`**（其余全部目录）——**两者都是 `pool: 'forks'`**。threads 池 worker 线程退出清理存在 better-sqlite3 NAPI 析构竞态，全量负载下密集建库 / 关库的测试偶发 SIGSEGV；forks 子进程隔离后全绿（各目录迁移的实证经过写在 config 头注释）。
- 两个 project 的 `setupFiles` 都含同一对：`tests/setup/forks-ipc-guard.ts`（把 forks worker 里真实的 tinypool `process.send` 通道收口，防运行时内部事件漏进 vitest runner）与 `tests/setup/user-data-isolation.ts`（本文主题，见下节）。

## 用户数据目录隔离（`tests/setup/user-data-isolation.ts`）

生产代码经 `electron/src/main/paths.ts` 的解析函数（`resolveUserDataDir` / `resolveDbPath` / `resolveLogsDir` 等）落点，口径是 `AP_USER_DATA_DIR ?? ~/.momo-studio`。隔离 setup 做了两层：

1. **缺省注入 + 钩子重断言**：每个测试文件级的临时目录（`os.tmpdir()` 之下，带 pid 与随机后缀）经 `process.env.AP_USER_DATA_DIR ??=` 注入——`??=` 不覆盖测试自己设的值；`beforeEach` 里再 `??=` 一次，兜住「同文件先行用例的 `afterEach` 把变量删了」的洞。
2. **路径模块回落注入口**：`paths.ts` 的 `__setDefaultUserDataDirForTest(isolatedRoot)`（仅测试导出，仓库名惯例 `__xxxForTest`）把「`AP_USER_DATA_DIR` 未设时的回落」从 `~/.momo-studio` 换成同一个临时目录。为什么必须有这一层，见下节事故；为什么在模块内注入而不是 `vi.mock`：`paths.ts` 的 8 个解析导出全部内部绑定模块局部函数，mock 单个导出拦不住其余，钩子重设 env 也挡不住相邻钩子之间微任务让步缝里的同步调用——注入之后回落本身不再是真实目录，与钩子顺序、微任务时序无关。
3. **注入值的存储**：进程级 `Symbol.for('momo-studio.paths.injectedDefaultUserDataDir')` 槽位（`paths.ts` 的 `INJECTED_SLOT`）。不用模块级变量，因为 `vi.resetModules()` 会重建模块图，reset 后动态 import 到的全新 paths 实例里模块级变量是 undefined；槽位跨模块图存活，reset 之后的新实例同样落到临时目录。

**回归锁**：`electron/tests/setup/user-data-isolation.test.ts`——微任务续体与宏任务两种残留形态、8 个解析导出的回落逐个覆盖、`vi.resetModules()` 之后的实例身份与落点，以及「摘掉 setup 里的注入调用锁就红」的变异基线。

### 覆盖面边界

注入口只覆盖测试进程自身的模块图。测试用 `fork` / `spawn` 拉起的**真实子进程**是全新的进程图：它的 `Symbol.for` 槽位是空的，不经本进程的注入口，**回落仍是 `~/.momo-studio`**。它只有 **env 继承**这一层保护（子进程拿到测试进程的 `AP_USER_DATA_DIR`）——env 恰好被删的窗口里拉起的子进程不在覆盖面内。

## 事故记录（为什么有这一层）

2026-11-27 09:28:23，一个失败用例的 `afterEach` 关库并删掉 `AP_USER_DATA_DIR` 之后，该用例的残留异步（promise 续体）在相邻钩子之间的微任务缝隙里重新 `getDb()`——当时回落是 `~/.momo-studio`，库落到了用户真实目录；`getDb()` 缓存连接，下一条用例在 `setupDb()` 之后拿到的就是这个回落的库，夹具数据写进了真实的 `~/.momo-studio/state.db`。这是既有漏洞（「`??=` + `beforeEach` 钉变量」防不住时序缝隙），由 `21566fab`（注入口 + setup 接线 + 回归锁）与 `c1b89734`（注入值改存进程级槽位，覆盖 `vi.resetModules()` 之后的新模块图）封堵。

## 测试写进真实钥匙串（2026-12-02 发现）

本文的隔离层只管 `~/.momo-studio` 下的**文件**，管不到 **macOS 登录钥匙串**。钥匙串模块（`src/main/storage/keychain.ts`）有**两条**测试缝：`setKeychainImpl(fake)`——整体替换门面实现，`setSecret` / `getSecret` / `deleteSecret` 都走注入的 `impl`、到不了 keytar，这是仓库主流惯例（`tests/storage/keychain-scope.test.ts` 头注「全仓既有 40+ 文件的 setKeychainImpl 注入惯例」）；`setKeytarBackendForTest(fake)`——只换 keytar 后端、门面实现仍走真实代码；路径会触发 `findSecretKeysByPrefix` 时必须用它——该函数直调 `loadKeytar()`，`setKeychainImpl` 挡不住（只调门面三函数的路径——如 `resolveApiKey`——两条缝都满足）。两条缝都没装、也没有把 keychain 模块整体 `vi.mock` 的测试，其门面调用走生产路径 `require('keytar')`，测试值写进用户真实钥匙串（service `Momo Studio`）。

发现经过：`tests/agent/start-chain-scope.test.ts`（提交 `c943c1c6`）定义了 `fakeKeytar` 却从未安装，`beforeAll` 里 `await setSecret('provider.prov-sc.api_key', 'k')` 实际打进了真实钥匙串。在作者机器上首写静默成功、测试全绿（代价是钥匙串里多了一条测试条目）；在护栏环境（包装脚本 `HOME` 重定向 + 另一个 Electron 二进制实例）下，（推断）**改写**别的实例写入的既有条目触发钥匙串授权等待，报「An unknown error occurred.」（等待时长随环境、数秒——推断），`beforeAll` 失败、用例被跳过。只重定向 `HOME` 的护栏挡不住首次静默写入，只能让后续跨实例改写显形（推断）。已核实用户真实钥匙串里有一批历史测试条目（如 `bot.@…test…:localhost.matrix_token`，Matrix 时代遗留）；既有条目是否清除由用户决定，测试与文档都不得擅自删改。

裸调核查（只读 grep，**启发式、时点数**；2026-12-02 复核：修复前 **1 个**——仅 `start-chain-scope.test.ts`，修复后 HEAD **0 个**；其余调用门面的测试均经两条测试缝（`setKeychainImpl` 54 个文件、`setKeytarBackendForTest` 8 个）或整模块 `vi.mock`（4 个）隔离，无裸调；间接消费（经生产代码转手、自身不 import 门面）不在识别范围——有界探针（2026-12-02，沿 14 个消费门面的生产模块追一跳）未发现间接裸调）。命令同时识别两条缝与整模块 mock、只豁免 `null` 复位、按 import 语句识别门面调用方（假实现类的方法定义不 import 门面，不会被误当调用）：

```bash
cd electron && perl -0ne '
  my $mocked = /vi\.mock\(\s*["\x27][^"\x27]*storage\/keychain["\x27]/;
  my $impl_installed = /\bsetKeychainImpl\s*\(/;
  my $backend_installed = 0;
  while (/\bsetKeytarBackendForTest\s*\(\s*([^),\s][^),]*?)\s*[,)]/g) { $backend_installed = 1 unless $1 eq "null"; }
  my $imports_facade = 0;
  while (/import\s*\{([^}]*)\}\s*from\s*["\x27][^"\x27]*storage\/keychain["\x27]/g) {
    $imports_facade = 1 if $1 =~ /\b(?:setSecret|getSecret|deleteSecret|findSecretKeysByPrefix)\b/;
  }
  my $calls_facade = /(?<!async )(?<!function )\b(?:setSecret|getSecret|deleteSecret|findSecretKeysByPrefix)\s*\(/;
  print "$ARGV\n" if $imports_facade && $calls_facade && !$mocked && !$impl_installed && !$backend_installed;
' $(grep -rl 'storage/keychain' tests --include='*.ts') | sort
```

无需全仓根治（裸调数 1 → 0）。可选加固（**待议**）：给 `loadKeytar()` 加测试期断言（测试进程里未装后端即抛），把「裸调」从靠 grep 巡检变成运行期即败；若走全局 setup 统一注入，须避开本文「新写测试要遵守的规则」一节记过的坑——对某模块有 `vi.mock` 的测试会被先导入的实例污染（`storage/db` 已有先例）。`start-chain-scope.test.ts` 的修法：参照 `tests/agent/team-scope-regression.test.ts` 的安装顺序（`setKeytarBackendForTest(fakeKeytar)` 在 `setSecret` 之前安装；该文件的复位在 `afterEach`）；「值落进假后端」的断言与 `afterAll` 传 `null` 复位是 `start-chain-scope.test.ts` 自身的形态。

## 新写测试要遵守的规则

- 用户数据目录一律经 `paths.ts` 的解析函数取（`resolveUserDataDir()` / `resolveDbPath()` / …），**不要自己拼 `~/.momo-studio` 或 `os.homedir()`**——拼出来的路径绕开隔离。
- 需要目录的夹具用临时目录（`os.tmpdir()` 之下），不要写进仓库或用户目录。
- `afterEach` 收干在途的异步与子进程：关库、停掉会继续跑的 runner / 定时器、等待或取消在途 promise。集成夹具在 `beforeEach` 开头先 `closeDb()`（先例：Task 12 的两个 roundtrip 夹具）——残留的缓存连接会让下一条用例拿到上一条的库。
- 不要在全局 setup 里导入 `storage/db`（`tests/single-instance.test.ts`、`tests/hub/manager.test.ts` 对该模块有 mock，全局导入会污染它们）。
- 渲染层的测试专用辅助模块（只被测试引用、自己不是测试文件）与使用它的代码同目录，文件名以 `.testing.ts` / `.testing.tsx` 结尾，文件头注明「测试专用」；不得被产品代码引用——`renderer/src/testing-modules-lock.test.ts` 把守（见 `AGENTS.md`「单元测试文件存放规范」）。
- electron 的测试专用辅助模块（`electron/tests/` 下不以 `.test.ts` 结尾的 `.ts` 文件——夹具 / 桩 / 假实现、`setupFiles` 引用的测试装置；`.js` / `.cjs` 夹具脚本同理）与使用它的测试同目录，不要求后缀（目录本身就是边界）；不得被 `electron/src` 引用，`electron/src` 也不得引用 `vitest`——`electron/tests/testing-boundary-lock.test.ts` 把守（见 `AGENTS.md`「单元测试文件存放规范」）。
- 测试提交的 scope 按 workspace 统一：渲染层用 `test(renderer)`、electron 用 `test(electron)`（不再新增 `test(stream)` 之类的子系统 scope）；文档提交用 `docs`。

## 开发机的额外护栏（可选）

仓库惯例之外，开发机上可以再加一层一次性目录护栏——给测试进程一次性 `HOME` / `TMPDIR` 的包装脚本：`HOME` 指向一次性目录（`os.homedir()` 以 `$HOME` 为准，回落目录随之落在一次性目录）、`TMPDIR` 指向另一个一次性目录且与 `HOME` 互不包含（macOS 沙箱的受限写策略放行「工作目录 + `os.tmpdir()` + `/private/tmp`」，`HOME` 若落在临时目录之下会反过来挡住写 `HOME` 的用例）。这是可选做法：注入口已经保证回落不是真实目录，包装脚本只是把失败态下的落点也挡在一次性目录里。

**验证方法**（跑重测试前后各一次）：

```bash
# 真实库的修改时间应始终不变（只读）
stat -f '%Sm' -t '%Y-%m-%d %H:%M:%S' ~/.momo-studio/state.db-wal
# 测试日志里不应出现真实库路径
#   grep '/Users/<你>/.momo-studio' <测试日志>   → 应无命中
```
