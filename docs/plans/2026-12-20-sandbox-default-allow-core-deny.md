# 沙箱「默认放行、只拒核心」实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** macOS seatbelt profile 从「默认拒绝再逐项放行」改成「默认放行再拒四条核心」，Docker 默认可用，模型拿到的工具描述与事实一致。

**Architecture:** 改动集中在 `sandbox/policy.ts`（清单）与 `sandbox/macos.ts`（剖面渲染）两个纯函数；写拦截检测加一个判定函数，子进程三处与主进程迟到兜底共用，使自启动位置的写失败不弹授权卡；工具描述按平台陈述事实。Linux 只随共享清单去掉 `~/.docker` 的遮蔽，Windows 不涉及。

**Tech Stack:** TypeScript（CommonJS 主进程）、macOS `sandbox-exec`（SBPL）、vitest（electron 套件经 `scripts/test.mjs`）。

**Spec:** `docs/specs/2026-12-19-sandbox-default-allow-core-deny-design.md`（已实施；设计者裁定与负责人裁定见附录 A 的 R1–R4，实施期修订见附录 B 的 B1–B14）。消费面矩阵：`.omo/feature-matrices/2026-12-19-sandbox-default-allow-core-deny.md`。

## Global Constraints

- Node 24；命令统一写 `npx pnpm@9.0.0`。TypeScript strict，禁止 `any`、`@ts-ignore`。
- 代码注释、文档、commit 说明用中文；Conventional Commits。
- 版本号不动（三处 `package.json` 的 alpha 号不加）。
- 单个测试文件：`cd electron && node scripts/test.mjs <文件路径>`；不要用裸 `vitest` / 裸 `node` 跑 electron 套件。
- 全量取数：先 `cd electron && npx pnpm@9.0.0 build` 重建 `electron/dist`，两个 workspace **依次**各跑一遍，命令后面什么都不加。
- electron 的 lint 只扫 `src/`：改动与新增的测试文件要手工 eslint。
- 测试不得触碰 `~/.momo-studio` 与真实钥匙串；真机测试的用户数据目录一律经 `paths.ts` 的解析函数取。
- 以下既有语义不变：写授权卡与撤销、网络设置、写域设置、严格 / 宽松两档、命令结果里的沙箱 tag（`seatbelt/net-on/fdw` 等）、三态决策、Windows 路径、IPC 与线协议。
- `FULL_DISK_WRITE_DENY_DARWIN` 的七条不得增删：`/System`、`/bin`、`/sbin`、`/usr`、`/etc`、`/private/etc`、`/Library`；re-allow 恒为 `/usr/local`。
- 原则锁：渲染出的 macOS profile 里不得出现任何兼容性的逐项 allow（设计 §2.3 反目标）。
- 不新增「单条命令到沙箱外跑」的通道；不收敛 `mach-lookup`；不改 Linux 的设备节点与自启动保护（设计 §7，留后续）。
- 分支：`feat/sandbox-default-allow-core-deny`，从 `main` 拉。设计文档目前是 `main` 工作区里的未跟踪文件，任务 1 一并提交。

## Review Focus

1. 被拦路径里混有自启动位置和普通目录时，只对普通目录弹卡——任务 4 的「混有普通路径」用例。
2. 输出里有 EPERM 但提取不到任何路径时，行为与现在一致（仍弹卡）——任务 4 的「签名命中但提取不到路径」用例。
3. 主进程的迟到兜底遇到只含自启动位置的失败结果，不弹卡——任务 4 的 `inspectEventBatch` 用例。
4. 用户为别的目录授权了 `~/Library`，之后再写 `~/Library/LaunchAgents`：仍 EPERM 且不弹卡、不空转——任务 2 的次序锁、任务 3 的「授权父目录后自启动位置仍不可写」、任务 4 的 `splitProtectedPaths` 用例。
5. 网络开时 profile 里不出现任何 network 规则（靠默认放行，不靠 allow 行）；网络关时 `(deny network*)` 是最后一条——任务 2 的网络用例与任务 3 的回环连接用例。

---

### Task 1: 策略层——敏感清单去掉 `~/.docker`，新增自启动位置清单

**Files:**
- Modify: `electron/src/main/sandbox/policy.ts:29-74`
- Modify: `electron/src/main/sandbox/types.ts:11-26`
- Modify: `electron/tests/sandbox/macos.test.ts`（只补类型必需的字段，断言不动）
- Test: `electron/tests/sandbox/policy.test.ts`

**Interfaces:**
- Produces: `sensitiveCandidates(home: string): string[]`——七条，不再含 `home/.docker`
- Produces: `autostartProtectedPaths(home: string): string[]`——固定超集 18 条，顺序锁定：`Library/LaunchAgents`；`.zshenv` `.zprofile` `.zshrc` `.zlogin` `.zlogout`；`.bashrc` `.bash_profile` `.bash_login` `.profile`；`.kshrc`；`.tcshrc` `.cshrc` `.login`；`.config/fish/config.fish` `.config/fish/conf.d`；`.xonshrc`；`.config/nushell`
- Produces: `ShellSandboxPolicy.protectedWritePaths: string[]`——必填；`buildPolicy` 用 `autostartProtectedPaths(home)` 填充，不做磁盘存在性过滤

- [ ] **Step 1: 写失败的测试**

`policy.test.ts` 把「敏感清单覆盖 kube / docker / netrc」改成不含 `.docker`，并新增两条：

```ts
it('敏感清单不再含 ~/.docker（Docker 默认可用，spec §6）', () => {
  const home = '/home/t';
  const list = sensitiveCandidates(home);
  expect(list).not.toContain(path.join(home, '.docker'));
  for (const seg of [['.ssh'], ['.gnupg'], ['.aws'], ['.config', 'gcloud'], ['.kube']]) {
    expect(list).toContain(path.join(home, ...seg));
  }
  expect(list).toContain(path.join(home, '.netrc'));
});

it('autostartProtectedPaths：固定超集 18 条、顺序锁定', () => {
  const home = '/home/t';
  // 期望值同样用 path.join 构造：被测函数走 path.join，写死的正斜杠字面量在
  // win32 上必红（CI 的 windows job 跑本套件）。条目与顺序即锁，逐条写死、不多不少。
  const expected = [
    ['Library', 'LaunchAgents'],
    ['.zshenv'], ['.zprofile'], ['.zshrc'], ['.zlogin'], ['.zlogout'],
    ['.bashrc'], ['.bash_profile'], ['.bash_login'], ['.profile'],
    ['.kshrc'],
    ['.tcshrc'], ['.cshrc'], ['.login'],
    ['.config', 'fish', 'config.fish'], ['.config', 'fish', 'conf.d'],
    ['.xonshrc'],
    ['.config', 'nushell'],
  ].map((seg) => path.join(home, ...seg));
  expect(autostartProtectedPaths(home)).toEqual(expected);
});

it('buildPolicy 把自启动清单透传进 protectedWritePaths，不做存在性过滤', () => {
  const p = buildPolicy(tmp, false);
  expect(p.protectedWritePaths).toEqual(autostartProtectedPaths(fs.realpathSync(os.homedir())));
  for (const x of p.protectedWritePaths) expect(x.startsWith(p.homeDir)).toBe(true);
});
```


- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/sandbox/policy.test.ts`
Expected: FAIL，`autostartProtectedPaths` 未导出；`.docker` 断言失败

- [ ] **Step 3: 实现**

`policy.ts`：`sensitiveCandidates` 去掉 `.docker` 一行，同步改函数注释与 `sensitiveCandidates` 上方的说明（去掉 docker 字样，注明「Docker 默认可用，2026-12-19 设计 §6」）。新增导出 `autostartProtectedPaths(home: string): string[]`，全部用 `path.join` 拼，顺序同 Interfaces。`buildPolicy` 返回对象加 `protectedWritePaths: autostartProtectedPaths(home)`。

`types.ts`：`ShellSandboxPolicy` 加 `protectedWritePaths: string[]`，注释写明「自启动位置，两种写域下都拒写、不做存在性过滤（2026-12-19 设计 §5.3）」。

`typecheck` 连测试一起查（`tsconfig.test.json` 含 `tests/**/*`），所以每个构造 `ShellSandboxPolicy` 的测试夹具都要补字段，各加 `protectedWritePaths: []`、其余不动：`macos.test.ts` 的 `mkPolicy` 默认值、两个 `fd` 夹具与「完整快照」里的字面量；`linux.test.ts` 的三处字面量。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd electron && node scripts/test.mjs tests/sandbox/policy.test.ts tests/sandbox/macos.test.ts`
Expected: PASS

Run: `cd electron && npx pnpm@9.0.0 typecheck`
Expected: 退 0

- [ ] **Step 5: 提交**

```bash
git add docs/specs/2026-12-19-sandbox-default-allow-core-deny-design.md docs/plans/2026-12-20-sandbox-default-allow-core-deny.md
git commit -m "docs: 沙箱默认放行只拒核心——设计文档与实施计划"
git add electron/src/main/sandbox/policy.ts electron/src/main/sandbox/types.ts electron/tests/sandbox/policy.test.ts electron/tests/sandbox/macos.test.ts electron/tests/sandbox/linux.test.ts
git commit -m "feat(sandbox): 敏感清单去掉 ~/.docker，新增自启动位置保护清单"
```

---

### Task 2: Seatbelt profile 重写——默认放行加四条核心

**Files:**
- Modify: `electron/src/main/sandbox/macos.ts:1-57`（整个 `renderSeatbeltProfile` 与文件头注释）
- Test: `electron/tests/sandbox/macos.test.ts`
- Test: `electron/tests/sandbox/sandboxed-spawn.test.ts:67-70`；同文件 darwin full-disk 用例的 profile 断言（原第 117 行）一并换——它认的是全盘 allow 行，新 full-disk 剖面没有
- Test: `electron/tests/agent/tools/shell-net-trust.test.ts`（`expectNet` 认的是 profile 里的 `(allow network*)`，新 profile 不再有这一行）

**Interfaces:**
- Consumes: Task 1 的 `sensitiveDirs`（七条）、`protectedWritePaths`
- Produces: `renderSeatbeltProfile(policy: ShellSandboxPolicy): string`，规则顺序固定为

```scheme
(version 1)
(allow default)
;; 凭据目录读 deny，逐条
(deny file-read* (subpath "<sensitiveDirs[i]>"))
;; 写域，二选一
;;   confined：
(deny file-write* (subpath "/"))
(allow file-write* (subpath "<workspaceDir>") (subpath "<tmpDir>") (subpath "/private/tmp"))
(allow file-write* (literal "/dev/null") (literal "/dev/ptmx"))
(allow file-write* (regex #"^/dev/ttys[0-9]+"))
(allow file-write* (subpath "<extraWriteDirs[i]>"))       ;; 逐条
;;   full-disk：
(deny file-write* (subpath "/System"))                      ;; 七条系统目录
(deny file-write* (subpath "<sensitiveDirs[i]>"))           ;; 凭据目录写 deny
(allow file-write* (subpath "/usr/local"))
;; 自启动位置，全部用 subpath（文件路径上 subpath 只匹配它自己）
(deny file-write* (subpath "<protectedWritePaths[i]>"))
;; 信号
(deny signal)
(allow signal (target self) (target children) (target same-sandbox))
(deny appleevent-send)
;; 仅 networkEnabled=false 时追加，且是最后一条
(deny network*)
```

- [ ] **Step 1: 重写 `macos.test.ts` 的断言**

夹具：`mkPolicy` 默认 `protectedWritePaths: ['/Users/dev/Library/LaunchAgents', '/Users/dev/.zshrc']`，两个 `fd` 夹具同值。删掉旧用例「骨架：deny default…」「网络关 → 无 network 放行…」「/dev/null 写入常态放行」的旧断言与两段 inline 快照，按下面重写。

实施期修订（2026-12-21，控制者裁定）：旧用例「敏感目录生成后置 deny 规则（覆盖前置 allow read）」一并删除——它断言读 deny 排在 `(allow file-read* (subpath "/"))` 之后，新 profile 没有这一行、`indexOf` 得 -1、断言空转；同一事实由下面的「凭据目录读 deny 在 allow default 之后」接住。「confined」用例里 workspace 的断言引用 `policy.workspaceDir`——`mkPolicy` 的 `workspaceDir` 是 `mkdtempSync` 出来的随机路径，不是快照夹具的固定值，原稿写死的 `/Users/dev/snapshot-ws` 必红。原则锁由 9 个拼写黑名单改成白名单（任务评审 Important，控制者裁定）：每个以 `(allow ` 开头的行必须恰为 `(allow default)`、以 `(allow file-write* ` 开头、或恰为三目标 signal 放行，并在 `networkEnabled` × `writeScope` × `extraWriteDirs` 的八种组合上各检一遍——两段快照只盖住 net-off × 空 `extraWriteDirs` 的两种写域，黑名单又拦不住 `(allow mach*)` 这类不在清单里的拼写；用例里的实现比裁定多三处收紧（非空转守卫——过滤器至少要认出 `(allow default)`；行先 `trim`；全文 `(allow ` 出现次数等于行首 allow 行数），后两处拦住缩进的 allow 与藏进别的规则同一行的 allow（2026-12-21 文档任务订正：原写「两处」，漏了非空转守卫——台账 Task 2 的 minor (deferred)）。

```ts
it('骨架：allow default 居首，不再有 deny default', () => {
  const p = renderSeatbeltProfile(mkPolicy({ networkEnabled: true }));
  const rules = p.split('\n').filter((l) => l !== '' && !l.startsWith(';'));
  expect(rules.slice(0, 2)).toEqual(['(version 1)', '(allow default)']);
  expect(p).not.toContain('(deny default)');
});

it('原则锁：allow 行只有 default / 写域放行 / 三目标 signal 三类，不留任何兼容性的逐项 allow（设计 §2.3 反目标）', () => {
  // 白名单而不是拼写黑名单——(allow mach*)、(allow process-fork) 这类不在任何拼写清单里的
  // 兼容放行也要拦。两段快照只盖住 net-off × 空 extraWriteDirs 的两种写域，这里把
  // networkEnabled × writeScope × extraWriteDirs 的八种组合都检一遍。
  const signalAllow = '(allow signal (target self) (target children) (target same-sandbox))';
  for (const networkEnabled of [true, false]) {
    for (const writeScope of ['confined', 'full-disk'] as const) {
      for (const extraWriteDirs of [[], ['/Users/dev/.rustup']]) {
        const combo = `networkEnabled=${networkEnabled} writeScope=${writeScope} extraWriteDirs=${extraWriteDirs.length} 个`;
        const p = renderSeatbeltProfile(mkPolicy({ networkEnabled, writeScope, extraWriteDirs }));
        const allowLines = p.split('\n').map((l) => l.trim())
          .filter((l) => l !== '' && !l.startsWith(';') && l.startsWith('(allow '));
        // 非空转：过滤器至少要认出 (allow default)，否则下面的循环一次都不跑
        expect(allowLines, `${combo}：没有认出任何 allow 行`).toContain('(allow default)');
        for (const line of allowLines) {
          const whitelisted = line === '(allow default)' || line.startsWith('(allow file-write* ') || line === signalAllow;
          expect(whitelisted, `${combo}：出现白名单之外的 allow 行「${line}」`).toBe(true);
        }
        // allow 不藏在别的行里（`(deny x) (allow y)` 同一行两条时行首检查看不见）：全文出现次数 = 行首 allow 行数
        const occurrences = p.split('(allow ').length - 1;
        expect(occurrences, `${combo}：有 allow 不在行首`).toBe(allowLines.length);
      }
    }
  }
});

it('凭据目录读 deny 在 allow default 之后', () => {
  const p = renderSeatbeltProfile(mkPolicy({ sensitiveDirs: ['/Users/dev/.ssh', '/Users/dev/.gnupg'] }));
  expect(p.indexOf('(deny file-read* (subpath "/Users/dev/.ssh"))')).toBeGreaterThan(p.indexOf('(allow default)'));
  expect(p).toContain('(deny file-read* (subpath "/Users/dev/.gnupg"))');
});

it('confined：先拒全盘写，再放行 workspace / tmp、/dev/null、伪终端节点', () => {
  const policy = mkPolicy();
  const p = renderSeatbeltProfile(policy);
  expect(p.indexOf('(deny file-write* (subpath "/"))')).toBeLessThan(p.indexOf('(allow file-write*'));
  expect(p).toContain(`(allow file-write* (subpath "${policy.workspaceDir}")`);
  expect(p).toContain('(allow file-write* (literal "/dev/null") (literal "/dev/ptmx"))');
  expect(p).toContain('(allow file-write* (regex #"^/dev/ttys[0-9]+"))');
  expect(p).not.toContain('(allow file-write* (subpath "/"))');
});

it('网络开 → 无任何 network 规则；关 → (deny network*) 是最后一条规则', () => {
  expect(renderSeatbeltProfile(mkPolicy({ networkEnabled: true }))).not.toContain('network');
  const off = renderSeatbeltProfile(mkPolicy({ networkEnabled: false }));
  expect(off.trimEnd().endsWith('(deny network*)')).toBe(true);
  expect(off).not.toContain('(allow network');
});
```

自启动与信号的锁（两种写域都要）：

```ts
it('自启动位置：两种写域下都有写 deny，排在全部写 allow 之后（含动态授权与 /usr/local re-allow）', () => {
  for (const scope of ['confined', 'full-disk'] as const) {
    const p = renderSeatbeltProfile(mkPolicy({ writeScope: scope, extraWriteDirs: ['/Users/dev/.rustup'] }));
    const lastAllowWrite = p.lastIndexOf('(allow file-write*');
    expect(lastAllowWrite).toBeGreaterThan(-1);
    expect(p.indexOf('(deny file-write* (subpath "/Users/dev/Library/LaunchAgents"))')).toBeGreaterThan(lastAllowWrite);
    expect(p.indexOf('(deny file-write* (subpath "/Users/dev/.zshrc"))')).toBeGreaterThan(lastAllowWrite);
  }
});

it('信号：先 deny signal，再放行 self / children / same-sandbox；没有 target others', () => {
  const p = renderSeatbeltProfile(mkPolicy());
  expect(p.indexOf('(deny signal)')).toBeLessThan(p.indexOf('(allow signal (target self) (target children) (target same-sandbox))'));
  expect(p).not.toContain('target others');
  expect(p).not.toContain('(allow signal (target self))');
});

it('Apple Events：(deny appleevent-send) 在位，位于信号段之后', () => {
  const p = renderSeatbeltProfile(mkPolicy());
  expect(p.indexOf('(deny appleevent-send)')).toBeGreaterThan(p.indexOf('(allow signal (target self)'));
});
```

两段新 inline 快照（网络关；快照夹具 `workspaceDir: '/Users/dev/snapshot-ws'`、`tmpDir: '/private/var/folders/xx/T'`、`sensitiveDirs: ['/Users/dev/.ssh']`）：

confined：

```scheme
(version 1)
(allow default)
(deny file-read* (subpath "/Users/dev/.ssh"))
(deny file-write* (subpath "/"))
(allow file-write* (subpath "/Users/dev/snapshot-ws") (subpath "/private/var/folders/xx/T") (subpath "/private/tmp"))
(allow file-write* (literal "/dev/null") (literal "/dev/ptmx"))
(allow file-write* (regex #"^/dev/ttys[0-9]+"))
(deny file-write* (subpath "/Users/dev/Library/LaunchAgents"))
(deny file-write* (subpath "/Users/dev/.zshrc"))
(deny signal)
(allow signal (target self) (target children) (target same-sandbox))
(deny appleevent-send)
(deny network*)
```

full-disk（没有全盘 allow 行、没有 `/dev/null` 行）：

```scheme
(version 1)
(allow default)
(deny file-read* (subpath "/Users/dev/.ssh"))
(deny file-write* (subpath "/System"))
(deny file-write* (subpath "/bin"))
(deny file-write* (subpath "/sbin"))
(deny file-write* (subpath "/usr"))
(deny file-write* (subpath "/etc"))
(deny file-write* (subpath "/private/etc"))
(deny file-write* (subpath "/Library"))
(deny file-write* (subpath "/Users/dev/.ssh"))
(allow file-write* (subpath "/usr/local"))
(deny file-write* (subpath "/Users/dev/Library/LaunchAgents"))
(deny file-write* (subpath "/Users/dev/.zshrc"))
(deny signal)
(allow signal (target self) (target children) (target same-sandbox))
(deny appleevent-send)
(deny network*)
```

其余既有用例按新事实调整名字与断言：`次序锁：/usr/local re-allow 在 deny /usr 之后`保留；`confined 态无全盘写行`保留；full-disk `extraWriteDirs 不渲染`保留；「凭据写遮蔽」三条改为——`sensitiveDirs 逐条生成 file-write* deny` 保留，次序锁改成「写 deny 在 `(allow default)` 之后」，`confined 态没有凭据目录的写 deny 行`（`not.toContain('(deny file-write* (subpath "/Users/dev/.ssh"))')`）。

`sandboxed-spawn.test.ts` 第 67–70 行改为：

```ts
// net-off 的 OS 层断言：profile 默认放行，断网靠末尾的 (deny network*)
expect(profile).toContain('(allow default)');
expect(profile.trimEnd().endsWith('(deny network*)')).toBe(true);
```

同文件 darwin full-disk 用例的 `expect(profile).toContain('(allow file-write* (subpath "/"))')` 换成下面两条（原稿漏列；新 full-disk 剖面没有全盘 allow 行，原断言必红）：

```ts
// full-disk 写剖面：没有 confined 的全盘写 deny 行，全盘写由 (allow default) 放开、
// 靠系统目录 deny 逐条收窄（2026-12-19 设计 §5.2）
expect(profile).toContain('(deny file-write* (subpath "/System"))');
expect(profile).not.toContain('(deny file-write* (subpath "/"))');
```

`tests/agent/tools/shell-net-trust.test.ts` 的 `expectNet`（原稿漏列）：darwin 分支靠 profile 的 `(allow network*)` 判网络开，新 profile 不再有这一行、`expectNet('on')` 必红；改成靠 `(deny network*)` 判网络关，连同文件头注释与函数注释：

```ts
expect(lastProfile?.includes('(deny network*)')).toBe(expected === 'off');
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/sandbox/macos.test.ts tests/sandbox/sandboxed-spawn.test.ts tests/agent/tools/shell-net-trust.test.ts`
Expected: FAIL（profile 仍是 deny default）

- [ ] **Step 3: 重写 `renderSeatbeltProfile`**

按 Interfaces 的顺序渲染；路径一律经 `escapeSeatbeltString`。文件头注释改写为新设计的要点：四条核心各对应哪一段、四条顺序约束（allow default 居首、信号先拒后放、network 拒绝在末、自启动 deny 在全部写 allow 之后）、`mach-lookup` 全放行是既有已知边界（设计 §12）。正则行里的 `#"` 形态照 Interfaces 原样输出。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd electron && node scripts/test.mjs tests/sandbox/`
Expected: PASS（本目录全部文件；既有失败 `win-process-view.test.ts:482` 除外——对检出路径长度脆弱的断言，与本任务无关）

Run: `cd electron && node scripts/test.mjs tests/agent/tools/`
Expected: PASS（`shell-net-trust.test.ts` 的网络态断言跟着 profile 换了事实）

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/sandbox/macos.ts electron/tests/sandbox/macos.test.ts electron/tests/sandbox/sandboxed-spawn.test.ts electron/tests/agent/tools/shell-net-trust.test.ts
git commit -m "feat(sandbox): seatbelt profile 改为默认放行加四条核心拒绝"
```

实施期的计划同步另起一条 `docs:` 提交，只含本文件（单类型纪律：feat 提交里不带计划文档）。

---

### Task 3: 真实 sandbox-exec 行为锁（macOS）

**Files:**
- Create: `electron/tests/sandbox/seatbelt-behavior.darwin.test.ts`

**Interfaces:**
- Consumes: `buildPolicy`、`renderSeatbeltProfile`（只用这两个）
- Produces: 仅测试

- [ ] **Step 1: 写测试文件**

文件头注释说明：用真实 `/usr/bin/sandbox-exec` 跑渲染出的 profile，锁设计 §5 的四条核心与三项放开的能力。动笔前读 `.opencode/skills/momo-test-rules/SKILL.md` 并照它写。

```ts
const skipAll = process.platform !== 'darwin' || !fs.existsSync('/usr/bin/sandbox-exec');
describe.skipIf(skipAll)('真实 seatbelt profile 行为锁（非 macOS 时整组跳过）', () => { … });
```

**HOME 在测试内指到临时目录。** electron 的测试护栏只隔离用户数据目录、不重定向 HOME（2026-12-21 核对：`tests/setup/`、`vitest.config.ts`、`scripts/test.mjs` 里都没有改 HOME）。不处理的话 `buildPolicy` 会把真实家目录的 `~/.ssh`、`~/.zshrc`、`~/Library/LaunchAgents` 渲染进 profile，行为锁一旦回归，测试命令就碰到用户的真实文件。做法：`beforeAll` 里先记下原来的 `process.env.HOME`，再用 `fs.mkdtempSync` 在 `/private/var/tmp` 下建临时目录、取它的 realpath 作为 `tmpHome` 并设成 `HOME`；`afterAll` 还原 `HOME` 并删除 `tmpHome`。（实施期订正，2026-12-21，按台账给文档任务的指针同步：原写「`fs.mkdtempSync` 建 `tmpHome`」，没说基目录与 realpath——`os.tmpdir()` 在 confined 可写面里、符号链接形态的路径对 seatbelt 的 `subpath` 过滤器不生效，理由见测试文件头与下文的实施期修订。）`os.homedir()` 在 POSIX 上现读 `$HOME`，改环境变量即生效。下文所有 `home` 都指 `tmpHome`。

辅助函数 `runSandboxed(scope, network, command, extraWriteDirs = [])`：`buildPolicy(ws, network, extraWriteDirs, scope)` → `renderSeatbeltProfile` → 写临时 `.sb` → `spawnSync('/usr/bin/sandbox-exec', ['-f', profile, '/bin/bash', '-c', command], { env: { HOME: home, PATH: process.env.PATH, TMPDIR: process.env.TMPDIR }, encoding: 'utf8', timeout: 15000 })`，返回 `{ status, stdout, stderr }`；`ws` 与 profile 都建在临时目录，`afterEach` 清理。`beforeAll` 里建 `path.join(home, '.ssh')` 与 `path.join(home, 'Library', 'LaunchAgents')` 两个夹具目录。

用例与断言：

| 用例名 | 命令 | 断言 |
|---|---|---|
| 给自己起的子进程发信号成功 | `sleep 30 & p=$!; kill $p && echo killed; wait $p 2>/dev/null; true` | `stdout` 含 `killed` |
| 杀沙箱外的进程被拒 | 测试先在沙箱外 `spawn('sleep', ['60'])`，命令 `kill <pid>` | `stderr` 含 `Operation not permitted`；随后 `process.kill(pid, 0)` 不抛；finally 杀掉它 |
| 凭据目录不可读 | `ls "$HOME/.ssh"` | `status` 非 0，`stderr` 含 `Operation not permitted` |
| confined：拒全盘写——不在可写面内的普通文件写不进（不是自启动位置、不带授权） | `touch "$HOME/momo-plain-probe"` | `stderr` 含 `momo-plain-probe: Operation not permitted`；沙箱外核对 `path.join(home, 'momo-plain-probe')` 不存在 |
| 自启动位置写入被拒（confined） | `true >> "$HOME/.zshrc"` | `stderr` 含 `Operation not permitted` |
| 自启动位置写入被拒（full-disk） | 同上 | 同上 |
| 授权父目录后自启动位置仍不可写 | `extraWriteDirs = [path.join(home, 'Library')]`；`touch "$HOME/Library/momo-probe" && rm -f "$HOME/Library/momo-probe" && touch "$HOME/Library/LaunchAgents/momo-probe"` | `stderr` 含 `LaunchAgents/momo-probe: Operation not permitted`；沙箱外核对 `LaunchAgents/momo-probe` 不存在 |
| 网络关：连本机端口被拒 | 测试先 `net.createServer().listen(0, '127.0.0.1')`；命令 `exec 3<>/dev/tcp/127.0.0.1/<port>` | `stderr` 含 `Operation not permitted` |
| 网络开：连本机端口成功 | 同上，`network = true` | `status` 为 0 |
| confined：伪终端节点可打开 | `: > /dev/ptmx` | `status` 为 0 |
| POSIX 共享内存可用 | `python3 -c "import multiprocessing.shared_memory as m; x=m.SharedMemory(create=True,size=64); print('shm-ok'); x.close(); x.unlink()"` | `stdout` 含 `shm-ok`；`python3` 起不来时 `it.skipIf` |

实施期修订（2026-12-21，评审修复环第 1 轮，控制者裁定）：用例表补「confined：拒全盘写」一行——原表没有依赖 confined `(deny file-write* (subpath "/"))` 的用例（删掉该行仍 10/10 绿），confined 退化成「除自启动 / 凭据外随处可写」时行为锁看不出来。补上之后有依赖它的用例的写规则至少五条（2026-12-22 回填订正：原写「每条规则都有依赖它的用例」按字面不成立，口径与设计附录 B 的 B8 一致）：拒全盘写 ← 这条探针；confined 的自启动 deny ← 「授权父目录后自启动位置仍不可写」；full-disk 的自启动 deny ← 「自启动位置写入被拒（full-disk）」；confined 的动态授权目录 allow ← 「授权父目录后自启动位置仍不可写」的前两步（阳性对照）；confined 的 `/dev/null` 与 `/dev/ptmx` 那一行 ← 「confined：伪终端节点可打开」（在拒全盘写之下只靠它）。没有用例依赖的写规则——confined 可写面 allow 的阳性半边、ttys regex、full-disk 独有的三组（七个系统目录 deny、凭据目录写 deny、`/usr/local` re-allow，只有 `macos.test.ts` 的 profile 锁盖着）；`(deny appleevent-send)` 没有行为用例是设计定的（证据是 profile 锁加主机验收）。「自启动位置写入被拒（confined）」作为「confined 下自启动位置写不进」的合取锁保留（它同时被拒全盘写与自启动 deny 拦住，两条一起去掉才写得进）。新探针同时把「授权父目录」的前提钉成断言：它依赖临时 HOME 不在 confined 可写面内（实现把临时 HOME 建在 `/private/var/tmp`），基目录被挪回 `os.tmpdir()` 时这条先红、「授权父目录」仍绿。对应的变异要求：删掉 confined 的拒全盘写 → 恰好这一条变红；删自启动 deny 整段、自启动 deny 挪到授权 allow 之前、授权 allow 不渲染 → 这一条保持绿。

- [ ] **Step 2: 跑测试**

Run: `cd electron && node scripts/test.mjs tests/sandbox/seatbelt-behavior.darwin.test.ts`
Expected: PASS；在非 macOS 或 HOME 未重定向的环境里整组 skip 且输出里可见

- [ ] **Step 3: 变异自证**

把 `macos.ts` 里 `(deny signal)` 临时改成 `(deny signal (target others))`、「杀沙箱外的进程被拒」用例必须变红；改回去。把自启动 deny 挪到授权 allow 之前、「授权父目录后自启动位置仍不可写」必须变红；改回去。（实施期订正，2026-12-21：第一句的预期红用例原写「授权父目录」是笔误——信号规则的变异与自启动写入无关，实测变红的是「杀沙箱外的进程被拒」、「授权父目录」保持绿。）

- [ ] **Step 4: 手工 eslint 并提交**

Run: `cd electron && npx pnpm@9.0.0 exec eslint tests/sandbox/seatbelt-behavior.darwin.test.ts`
Expected: 0 errors

```bash
git add electron/tests/sandbox/seatbelt-behavior.darwin.test.ts
git commit -m "test(sandbox): 真实 sandbox-exec 行为锁——四条核心与放开的信号、伪终端、共享内存"
```

---

### Task 4: 自启动位置写失败不弹授权卡

**Files:**
- Modify: `electron/src/main/agent/tools/sandbox-write-hint.ts`（文末新增）
- Modify: `electron/src/main/agent/tools/shell-tools.ts:585-600`（`bashOnce` 收尾）与 `:354-370`（`gateEndedCommand`）
- Modify: `electron/src/main/agent/tools/shell-background.ts:499-512`
- Modify: `electron/src/main/sandbox/write-blocked-emit.ts:442-443`
- Test: `electron/tests/agent/tools/sandbox-write-hint.test.ts`、`electron/tests/sandbox/write-blocked-emit.test.ts`
- Test（实施期追加，见文末「实施期修订」）：`electron/tests/agent/tools/shell-tools.test.ts`、`electron/tests/agent/tools/shell-background.test.ts`——子进程三处收尾的真跑接线锁

**Interfaces:**
- Consumes: Task 1 的 `autostartProtectedPaths`（从 `sandbox-write-hint.ts` 里 `import { autostartProtectedPaths } from '../../sandbox/policy'`——该模块只依赖 fs / os / path）
- Produces:
  - `export const PROTECTED_WRITE_HINT: string`
  - `export function splitProtectedPaths(paths: string[], protectedPaths: readonly string[]): { others: string[]; protectedHit: boolean }`——命中 = `p === x || p.startsWith(x + '/')`；`others` 是未命中的原样路径
  - `export function splitProtectedWrite(command: string, text: string, cwd: string | undefined, home: string): { dirs: string[]; protectedOnly: boolean }`——不带 tag 的核心，四处调用点共用的那一份（实施期修订，评审修复环第 1 轮）
  - `export interface WriteBlockDecision { blocked: boolean; dirs: string[]; protectedOnly: boolean }`
  - `export function decideWriteBlock(tag: string, command: string, stderr: string, stdout: string, cwd: string | undefined, home: string): WriteBlockDecision`

`splitProtectedWrite` 的语义：`extracted = extractBlockedPaths(command, text, '', cwd)`；`{ others, protectedHit } = splitProtectedPaths(extracted, autostartProtectedPaths(home))`；`dirs = normalizeGrantDirs(others, home)`——系统根与定位不到的噪声在这里被剔掉（错误行 `/bin/bash: /home/u/.zshrc: Operation not permitted` 会被提取成两条路径，`/bin/bash` 归一后落在系统根拒绝清单里）；`protectedOnly = protectedHit && dirs.length === 0`。顺序不可换：LaunchAgents 下的路径归一后会变成可授权的 `~/Library`。

`decideWriteBlock` 的语义：`core = splitProtectedWrite(command, stderr + '\n' + stdout, cwd, home)`；`protectedOnly = SANDBOXED_TAG.test(tag) && core.protectedOnly`；`blocked = detectWriteBlocked(tag, stderr, stdout) && !protectedOnly`；`dirs = blocked ? core.dirs : []`。

实施期修订（2026-12-21，评审前，控制者裁定）：`protectedOnly` 原写作 `protectedHit && dirsIfAny.length === 0`、不看 tag，宽松模式（`unsandboxed:*`）下同样的输出也会附提示——那句提示针对的是沙箱拒绝，宽松模式下没有沙箱、EPERM 是真实的文件系统权限，「沙箱始终不允许 Agent 写入」是假话。加沙箱化 tag 这个条件；仍然不复用 `detectWriteBlocked` 的结论，因为 full-disk 的 tag 下签名检测不触发而自启动位置照拒、提示要照附。`gateEndedCommand` 不另加 tag 条件（入口条件见 Step 3）。

实施期修订（2026-12-21，评审修复环第 1 轮，控制者裁定）：原稿 Step 3 让 `gateEndedCommand` 与 `inspectEventBatch` 各自手拼「提取 → 剔 → 归一 → 空判」，与 `decideWriteBlock` 的函数体逐字同形（只少 tag 一个合取项）——同一个判定三份，任何一份单独演化都无声（实测：把读取门控那一份的顺序换成「先归一再剔」，当时 55 条相关用例一条都不红）。收敛成上面的 `splitProtectedWrite`：`decideWriteBlock` = 核心加 tag 条件，`gateEndedCommand` 与 `inspectEventBatch` 直接调核心，两处入口条件一字不动。配套两件事：① LaunchAgents **目录形态**的用例（判定级与迟到兜底各一条）——此前的用例全是 `.zshrc` 文件形态，它对顺序不敏感（归一成 `~/.zshrc` 后仍精确命中清单），目录形态归一后变成可授权的 `~/Library`，顺序被换掉时会弹 `~/Library` 的卡；② 源码读取型锁「判定只住在一处」——剔除原语 `splitProtectedPaths` / `autostartProtectedPaths` 只许在 `sandbox-write-hint.ts` 与 `policy.ts` 里被调（实现者追加，先例 `win-process-registry.test.ts` 的「两端契约」）。

`PROTECTED_WRITE_HINT` 定稿文案：

```text
⚠ 这是自启动位置（LaunchAgents 或 shell 启动文件），沙箱始终不允许 Agent 写入，授权卡也放不开。需要改动请直接告诉用户要改什么；不要换路径、换工具或经别的程序绕过。
```

- [ ] **Step 1: 写失败的测试**

`sandbox-write-hint.test.ts`：第 52–62 行夹具里的 `.docker` 换成 `.kube`（注释同步——`.docker` 已不再读屏蔽）。新增：

```ts
describe('splitProtectedPaths / decideWriteBlock（自启动位置不弹卡，设计 §5.3）', () => {
  const PROTECTED = ['/h/Library/LaunchAgents', '/h/.zshrc'];

  it('splitProtectedPaths：文件与前缀命中，其余留给授权', () => {
    expect(splitProtectedPaths(['/h/.zshrc', '/h/Library/LaunchAgents/x.plist', '/h/.cargo/registry/a'], PROTECTED))
      .toEqual({ others: ['/h/.cargo/registry/a'], protectedHit: true });
    expect(splitProtectedPaths(['/h/.zshrc.bak', '/h/Library/Caches'], PROTECTED))
      .toEqual({ others: ['/h/.zshrc.bak', '/h/Library/Caches'], protectedHit: false });
  });

  it('只含自启动位置 → 不弹卡（confined 与 full-disk 的 tag 都判 protectedOnly；错误行自带的 /bin/bash 是系统根噪声，不算普通路径）', () => {
    const err = `/bin/bash: /h/.zshrc: Operation not permitted`;
    for (const tag of ['seatbelt/net-on', 'seatbelt/net-on/fdw']) {
      expect(decideWriteBlock(tag, 'true >> ~/.zshrc', err, '', '/ws', '/h'))
        .toEqual({ blocked: false, dirs: [], protectedOnly: true });
    }
  });

  // 实施期追加（2026-12-21，控制者裁定）：提示只针对沙箱拒绝——宽松模式下没有沙箱，
  // 同样的 EPERM 是真实的文件系统权限，不算 protectedOnly、不附提示
  it('非沙箱 tag（宽松模式）→ 同样的输出不算 protectedOnly：没有沙箱，EPERM 是真实权限，不附提示', () => {
    expect(decideWriteBlock('unsandboxed:x', 'true >> ~/.zshrc', '/bin/bash: /h/.zshrc: Operation not permitted', '', '/ws', '/h'))
      .toEqual({ blocked: false, dirs: [], protectedOnly: false });
  });

  // 实施期追加（2026-12-21，评审修复环第 1 轮）：LaunchAgents 目录形态——.zshrc 文件形态对
  // 「先剔再归一」的顺序不敏感（归一成 /h/.zshrc 后仍精确命中清单），目录形态归一后会变成
  // 可授权的 /h/Library，只有先剔再归一才判得成 protectedOnly
  it('LaunchAgents 目录形态同样只算 protectedOnly（归一后会变成可授权的 /h/Library——必须先剔再归一）', () => {
    const err = `mkdir: /h/Library/LaunchAgents/x.plist: Operation not permitted`;
    for (const tag of ['seatbelt/net-on', 'seatbelt/net-on/fdw']) {
      expect(decideWriteBlock(tag, 'mkdir -p ~/Library/LaunchAgents', err, '', '/ws', '/h'))
        .toEqual({ blocked: false, dirs: [], protectedOnly: true });
    }
  });

  it('混有普通路径 → 只对普通路径弹卡', () => {
    const err = '/bin/bash: /h/.zshrc: Operation not permitted\ncp: /h/.cargo/registry/a: Operation not permitted';
    expect(decideWriteBlock('seatbelt/net-on', 'cp x ~/.cargo/registry/a', err, '', '/ws', '/h'))
      .toEqual({ blocked: true, dirs: ['/h/.cargo'], protectedOnly: false });
  });

  it('签名命中但提取不到路径 → 行为不变（blocked、dirs 空）', () => {
    expect(decideWriteBlock('seatbelt/net-on', 'make', 'Operation not permitted', '', '/ws', '/h'))
      .toEqual({ blocked: true, dirs: [], protectedOnly: false });
  });

  it('未命中签名 → 全空', () => {
    expect(decideWriteBlock('seatbelt/net-on', 'ls', '', 'ok', '/ws', '/h'))
      .toEqual({ blocked: false, dirs: [], protectedOnly: false });
  });

  it('PROTECTED_WRITE_HINT 文案', () => {
    expect(PROTECTED_WRITE_HINT).toContain('自启动位置');
    expect(PROTECTED_WRITE_HINT).toContain('告诉用户');
    expect(PROTECTED_WRITE_HINT).toContain('不要换路径');
  });
});
```

`write-blocked-emit.test.ts` 新增两条（事件构造照该文件既有用例）：`inspectEventBatch：只含自启动位置的失败结果不产出授权信号`（result 文本含 `sandbox: seatbelt/net-on` 行与 `${path.join(os.homedir(), '.zshrc')}: Operation not permitted`，返回 `null`）；`混有普通路径时 dirs 不含自启动位置`（另一行是 `${path.join(os.homedir(), '.cargo')}/registry/a: Operation not permitted`，返回的 `dirs` 等于 `[path.join(os.homedir(), '.cargo')]`——HOME 下的路径归并到第一级，不查磁盘）。

实施期追加（2026-12-21，评审修复环第 1 轮）：迟到兜底同样补一条 LaunchAgents 目录形态——上面两条与判定级用例全是 `.zshrc` 文件形态，核心函数的顺序被换成「先归一再剔」时它们照绿、会弹 `~/Library` 的卡：

```ts
it('LaunchAgents 目录形态同样不产出授权信号（归一后会变成可授权的 ~/Library——必须先剔再归一）', () => {
  const result = [
    'exit_code: 1',
    '',
    'sandbox: seatbelt/net-on',
    '',
    'stderr:',
    `mkdir: ${path.join(HOME, 'Library', 'LaunchAgents', 'x.plist')}: Operation not permitted`,
  ].join('\n');
  expect(inspectEventBatch([mkStart('c-au5', 'mkdir -p ~/Library/LaunchAgents'), mkResult('c-au5', result)])).toBeNull();
});
```

变异自证（评审修复环第 1 轮）：把 `splitProtectedWrite` 的顺序改成「先归一再剔」→ 恰好上面两条目录形态用例变红，现有的 `.zshrc` 文件形态用例（判定级、四处接线、迟到兜底）全部保持绿。

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/agent/tools/sandbox-write-hint.test.ts tests/sandbox/write-blocked-emit.test.ts`
Expected: FAIL，`splitProtectedPaths` / `decideWriteBlock` / `PROTECTED_WRITE_HINT` 未导出

- [ ] **Step 3: 实现并接入四处**

`sandbox-write-hint.ts` 按 Interfaces 实现。

`shell-tools.ts` 的 `bashOnce` 收尾（`const blocked = detectWriteBlocked(...)` 到 `resolve({...})`）换成：

```ts
const decision = decideWriteBlock(plan.tag, command, stderr, stdout, ctx.workspaceDir, os.homedir());
if (decision.blocked) parts.push(WRITE_BLOCKED_HINT);
else if (decision.protectedOnly) parts.push(PROTECTED_WRITE_HINT);
resolve({ text: parts.join('\n\n'), blocked: decision.blocked, dirs: decision.dirs });
```

`shell-tools.ts` 的 `gateEndedCommand`：在构造 `blocked` 之前调核心（实施期修订，评审修复环第 1 轮——原稿在这里手拼了四行「提取 → 剔 → 归一 → 空判」）

```ts
const core = splitProtectedWrite(cmd.command, `${errWindow}\n${outWindow}`, ctx.workspaceDir, os.homedir());
if (core.protectedOnly) return PROTECTED_WRITE_HINT;
```

下面的 `dirs` 用 `core.dirs`，其余不动——这里本来就不调 `detectWriteBlocked`，既有行为不变。

实施期查证（2026-12-21）：`gateEndedCommand` 自身不看 tag，但入口有门——它只有一个调用方（`shell-tools.ts` 的 `execute` 把它作为回调交给 `readBackground`），`readBackground` 只在命令 `ended` 且第一次检查、`detectWriteBlocked(cmd.sandboxTag, …)` 命中时才调它，而 `detectWriteBlocked` 首行就是 `if (!SANDBOXED_TAG.test(tag)) return false`。非沙箱 tag 进不了门，所以这里不另加 tag 条件；配套的负控制（非沙箱 tag 的后台命令结束后读取照常返回形态 D、不换提示、不上报）在 `shell-background.test.ts` 的「后台命令读取门控的入口条件」。

`shell-background.ts` 显式后台握手段同 `bashOnce` 的换法。

`write-blocked-emit.ts` 的 `inspectEventBatch`：`detectWriteBlocked('seatbelt/x', result)` 之后调核心（实施期修订，评审修复环第 1 轮——原稿同样手拼了四行）；信号里的 `dirs` 取 `core.dirs`

```ts
const core = splitProtectedWrite(command, result, undefined, os.homedir());
if (core.protectedOnly) continue;
```

（替换原来那行 `const dirs = normalizeGrantDirs(extractBlockedPaths(command, result), os.homedir());`。主进程没有工作空间语境，`cwd` 不传——与原先 `extractBlockedPaths(command, result)` 的缺省一致。）

- [ ] **Step 4: 跑测试确认通过**

Run: `cd electron && node scripts/test.mjs tests/agent/tools/ tests/sandbox/`
Expected: PASS

Run: `cd electron && npx pnpm@9.0.0 typecheck && npx pnpm@9.0.0 lint`
Expected: 退 0

- [ ] **Step 5: 手工 eslint 并提交**

Run: `cd electron && npx pnpm@9.0.0 exec eslint tests/agent/tools/sandbox-write-hint.test.ts tests/sandbox/write-blocked-emit.test.ts`
Expected: 0 errors

```bash
git add electron/src/main/agent/tools/sandbox-write-hint.ts electron/src/main/agent/tools/shell-tools.ts electron/src/main/agent/tools/shell-background.ts electron/src/main/sandbox/write-blocked-emit.ts electron/tests/agent/tools/sandbox-write-hint.test.ts electron/tests/sandbox/write-blocked-emit.test.ts
git commit -m "feat(sandbox): 自启动位置写失败不弹授权卡——子进程三处与主进程迟到兜底统一剔除"
```

实施期修订（2026-12-21）：

- **接线锁**：原稿只点名两个测试文件，子进程三处收尾没有锁——把 `bashOnce` 整段退回旧逻辑，判定矩阵照样全绿。`shell-tools.test.ts` 补两条 `bashOnce` 的真跑接线（只含自启动位置 → 不上报、不进等待循环、结果尾部逐字附提示；混有普通路径 → 照常上报与等待、`dirs` 只含普通路径）与一条负控制（非沙箱 tag → 不附提示）；`shell-background.test.ts` 补两条（显式后台握手形态 A；后台命令结束后的第一次读取）与一条负控制（读取门控的入口条件，见 Step 3 的实施期查证）。命令都只回显一行同形错误、不写任何真文件；真跑 seatbelt 的用例是 `itDarwin`。
- **迟到兜底用例多断一个形态**：`write-blocked-emit.test.ts` 的「只含自启动位置」除原稿的 result 文本外，还断了结果尾部已带 `PROTECTED_WRITE_HINT` 的形态（子进程收尾改完后事件流里的真实形状）同样返回 `null`。
- **提交与 Step 5 的出入**：代码是三条提交——上面这条 `feat`（实际 8 个文件，含两个接线锁文件）、tag 条件的修复 `fix(sandbox): 自启动位置提示只在沙箱化 tag 下附带——宽松模式下的 EPERM 是真实权限，不是沙箱拒绝`、评审修复环第 1 轮的收敛 `refactor(sandbox): 自启动位置的判定收敛成一个核心函数 splitProtectedWrite——四处调用点不再各拼一份`（见下一条）。
- **tag 条件的变异自证**：去掉 `decideWriteBlock` 的 `SANDBOXED_TAG.test(tag) &&` → 恰好「非沙箱 tag」用例与 `bashOnce` 的负控制变红；把 `readBackground` 结束检测里的 `cmd.sandboxTag` 换成写死的 `seatbelt/x` → 恰好读取门控入口的负控制变红（该文件其余既有用例都抓不住这个变异）。
- **评审修复环第 1 轮（判定收敛，2026-12-21）**：原稿的 `gateEndedCommand` 与 `inspectEventBatch` 各手拼一份管线，与 `decideWriteBlock` 的函数体逐字同形——同一个判定三份。收敛成 `splitProtectedWrite`（Interfaces 里的实施期修订有全文），两处调用点各剩一行调用、入口条件一字不动；`sandbox-write-hint.ts` 的头注与 `write-blocked-emit.ts` 的注释改成与代码一致。变异自证（都在 `refactor` 提交上）：核心的顺序换成「先归一再剔」→ 恰好两条目录形态用例变红、其余 141 条全绿；在调用点重新手拼一份（顺序正确）→ 142 条行为用例全绿、只有源码读取型锁变红。实现者报告 §1「四处调用点都调它，没有任何一处重写判断」当时与代码不符，已订正。

---

### Task 4b: 文件写工具的硬门控对自启动位置不弹卡

**Files:**
- Modify: `electron/src/main/sandbox/policy.ts`（新增导出 `isProtectedWritePath`——文件写侧的自启动位置判定；叶子模块，`files/` 可以依赖它，反过来不行。修复环第 1 轮：补反向规则与大小写折叠）
- Modify: `electron/src/main/files/workspace-fs.ts`（`assertInWorkspace` 加可选的写模式 `{ write?: boolean }`；新增导出 `AutostartWriteError` 与文案前缀常量 `AUTOSTART_WRITE_DENIED_PREFIX`；`writeFile` / `createFile` / `createDir` / `deletePath` / `rename`〔源与目标都传〕传 `{ write: true }`——界面 IPC 等其它调用方的纵深防御）
- Modify: `electron/src/main/agent/tools/file-tools.ts`（`write_file` / `edit_file` / `mv`〔源与目标〕的写意图预检传 `{ write: true }`；`rm` 在 op 开头加一道显式的写意图预检——它的第一道检查原先藏在共享的 `toJournalRelPath` 里）
- Modify: `electron/src/main/agent/tools/apply-patch-tools.ts`（`apply_patch` 路径校验循环里的预检传 `{ write: true }`）
- Modify: `electron/src/main/agent/tools/office-tools.ts`（修复环第 1 轮：`office_copy` 目标端的预检传 `{ write: true }`，排在读源与记账之前，命中直接回固定提示；源端保持读模式）
- Modify: `electron/src/main/agent/tools/write-grant-tool.ts`（`runWithWriteGrant`：按类型或文案前缘认 `AutostartWriteError` → 固定提示；越界分支不再判自启动位置）
- Modify: `electron/src/main/agent/tools/sandbox-write-hint.ts`（订正 `splitProtectedWrite` 的 doc——它把 bash 错误行的 `/bin/bash` 噪声写成「顺序不可换」的成因，其实对顺序不敏感，真正让顺序要紧的只有目录形态；`isProtectedWritePath` 首轮曾落在这里，第 2 轮挪到 `policy.ts`）
- Test: `electron/tests/sandbox/policy.test.ts`、`electron/tests/files/workspace-fs.test.ts`、`electron/tests/agent/tools/write-grant-tool.test.ts`、`electron/tests/agent/tools/write-grant-file-tools.test.ts`、`electron/tests/agent/tools/sandbox-write-hint.test.ts`、`electron/tests/agent/tools/office/office-tools.test.ts`

**Interfaces:**
- Consumes: Task 1 的 `autostartProtectedPaths(home)`；Task 4 的 `PROTECTED_WRITE_HINT`
- Produces: `export function isProtectedWritePath(rawPath: string, home: string): boolean`（`sandbox/policy.ts`）——先按「realpath 优先、resolve 兜底」归一，再对照 `autostartProtectedPaths(home)`。**两条规则**：正向——等于清单条目，或在条目之下（`p === x || p.startsWith(x + '/')`）；反向（修复环第 1 轮，发现 1）——是清单条目的真祖先（`x.startsWith(p + '/')`，按段算）：`rm` / `mv` 一个「包含条目」的父目录（`~/.config/fish`、`~/.config`、`~/Library`、`~`）同样改动自启动状态；与条目无关的路径（`~/.config/<别的 app>`）不受影响；副作用可接受——`write_file <已存在的这类目录>` 由 EISDIR 变成固定提示、`mkdir ~/.config` 被拒（目录已存在时由空操作变成拒绝，不存在时同样被拒——2026-12-22 整分支评审 M4 改准；bash 侧在祖先目录 literal deny 落地后同形）。**大小写折叠**（发现 2）——darwin / win32 上两侧按小写折叠后再比（卷大小写不敏感，而归一用的 `fs.realpathSync` 保留输入拼写；清单条目里 `Library` / `LaunchAgents` 有大写，不能只折一侧），linux 精确比较。home 取 `os.homedir()` 的原样拼写与它的 realpath 两种（`$HOME` 可以是符号链接形态，而 WorkspaceFS 传进来的 canonical 是 realpath 形态）。正向规则与 `splitProtectedPaths` 相同，两份由 `tests/sandbox/policy.test.ts` 的同步锁钉成同一个答案（`policy.ts` 是叶子，import 不了 `sandbox-write-hint.ts`——会成环）；反向规则两侧都有（2026-12-22 复审残留修复 R2 更正：此处原写「文件写侧独有，bash 侧刻意不跟」——祖先目录的 literal deny〔整分支评审修复波 A1〕落地后，`mkdir ~/.config`、`touch ~` 被内核拒绝、报错行给的就是祖先路径，提示层不认它就弹一张放不开的授权卡；bash 侧自 R2 起同跟，比较前另做词法消解）；大小写折叠仍是文件写侧独有。`splitProtectedPaths` 仍是纯字符串逻辑（R2 起比较前多一道词法消解）。唯一的调用方是 `WorkspaceFS` 的写模式。
- Produces: `export class AutostartWriteError extends Error`（`files/workspace-fs.ts`；`name = 'AutostartWriteError'`，文案 `AUTOSTART_WRITE_DENIED_PREFIX + <原始路径>`）与 `export const AUTOSTART_WRITE_DENIED_PREFIX = '自启动位置禁止写入: '`——**前缀是契约**（第 3 轮裁定 2）：`runWithWriteGrant` 按它辨认被包了一层的错误；逐字锁在 `tests/files/workspace-fs.test.ts`。
- Produces: `WorkspaceFS.assertInWorkspace(relativeOrAbsolutePath: string, opts?: { write?: boolean }): string`——写模式下，算出 `canonical` 之后、逐根判定之前，`isProtectedWritePath(canonical, os.homedir())` 为真就抛 `AutostartWriteError`，与是否已被某个根覆盖无关。读路径（`readFile` / `readFiles` / `statSize` / `listDir` / `exists`）与既有调用方不传 `opts`，行为不变。传 `{ write: true }` 的有两类：五个写方法（纵深防御），与工具的五处写意图预检（第 3 轮裁定 1：`write_file` / `edit_file` / `mv` 的源与目标 / `rm` / `apply_patch` 的路径校验——未被授权时在第一道检查就抛类型化错误）。
- 行为：自启动位置**只有一条路**——工具的写意图预检、或写方法本身抛 `AutostartWriteError`，`runWithWriteGrant` 在 catch 里、`extractOutOfWsPath` 之前遇到它直接返回 `PROTECTED_WRITE_HINT`（不上报、不等待、不重执行）。辨认同时认两种：`instanceof AutostartWriteError`，或错误文案含 `AUTOSTART_WRITE_DENIED_PREFIX`（`apply_patch` 的执行体会把 op 阶段的错误包成普通 `Error`）。越界分支（提取出 `rawPath` 之后）只管普通越界，不再判自启动位置（第 2 轮保留的提前返回已在第 3 轮删除）。`office_copy` 不经 `runWithWriteGrant`（它从来不为普通越界弹卡，包进去等于给普通越界凭空加上弹卡行为）：目标端的写意图预检排在读源与记账之前，自己接 `AutostartWriteError`、命中直接返回 `PROTECTED_WRITE_HINT`——不写账本条目、不弹卡。

背景（执行期补立，2026-12-21）：文件写工具（`write_file` / `edit_file` / `apply_patch`）不套 OS 沙箱，走 `WorkspaceFS` 加授权卡；此前指向自启动位置会弹卡、用户放行后写得成，与「自启动位置没有授权卡出口」不一致。设计 §5.3 的行为要求是概括的，计划原先只在 bash 的四处落了这一条。首轮只在越界分支里判；控制者评审前裁定把检查挪到写入之前（`WorkspaceFS` 写模式），盖住首轮漏掉的「已授权的 extra 根」「相对路径」两种形态。

- [ ] **Step 1: 写失败的测试**

`sandbox/policy.test.ts` 新增（前两条是首轮的原样代码、随函数挪家；后两条第 2 轮追加）：

```ts
describe('isProtectedWritePath（文件写侧的自启动位置判定，Task 4b）', () => {
  it('自启动文件与目录前缀命中；兄弟路径不命中', () => {
    expect(isProtectedWritePath('/h/.zshrc', '/h')).toBe(true);
    expect(isProtectedWritePath('/h/Library/LaunchAgents/x.plist', '/h')).toBe(true);
    expect(isProtectedWritePath('/h/.zshrc.bak', '/h')).toBe(false);
    expect(isProtectedWritePath('/h/Library/Caches', '/h')).toBe(false);
  });

  it('.. 段词法消解后再判（不存在的路径 realpath 兜底为 resolve）', () => {
    expect(isProtectedWritePath('/h/Library/Caches/../LaunchAgents/x.plist', '/h')).toBe(true);
  });

  it('反向规则：条目的真祖先也命中（/h、/h/Library、/h/.config、/h/.config/fish）；与条目无关的不命中', …);   // 修复环第 1 轮

  it('大小写折叠：/h/Library/LAUNCHagents/x.plist 在 darwin / win32 上命中，linux 上不命中', …);            // 修复环第 1 轮

  it('HOME 是符号链接形态时两种拼写都认：原样拼写（$HOME 前缀的路径）与 realpath（WorkspaceFS 的 canonical）', …);

  it('与 splitProtectedPaths 的命中规则同步（含祖先形态的输入——两侧同一个答案）', …);   // 2026-12-22 复审残留修复 R2：输入表补回祖先形态
});
```

`files/workspace-fs.test.ts` 新增一组 `WorkspaceFS 写模式 × 自启动位置`——**HOME 必须指到临时目录**（`beforeAll` 记下原值并设成临时目录、`afterAll` 还原并删除；`os.homedir()` 在 POSIX 上现读 `$HOME`；检查一旦失效，拿真实 `.zshrc` 当目标的测试会覆盖用户的真实文件）。HOME 用 `mkdtemp` 的原样拼写（macOS 上是 `/var → /private/var` 的符号链接形态）：

| 用例名 | 安排 | 断言 |
|---|---|---|
| 错误类型 | extra 根 = HOME | `writeFile(<HOME>/.zshrc)` 抛 `AutostartWriteError`，`name` 与文案（带原始路径）对；文件不存在 |
| 文案契约（第 3 轮） | 纯字符串 | `AUTOSTART_WRITE_DENIED_PREFIX` 逐字等于 `自启动位置禁止写入: `；`new AutostartWriteError('/h/.zshrc').message` 以它开头、逐字等于 `自启动位置禁止写入: /h/.zshrc` |
| extra 根已覆盖 HOME | extra 根 = HOME | 拒绝，文件不存在 |
| 相对路径形态 | 工作空间建在 `<HOME>/ws` | `writeFile('../.zshrc')` 拒绝（有 / 无 extra 根都是） |
| rename 的目标端 | extra 根 = HOME | `rename(<源>, <HOME>/Library/LaunchAgents/x.plist)` 拒绝；源不动、目标不存在 |
| 删除 / 建目录 / touch | 同上 | `deletePath(<HOME>/.zshrc)`、`createDir(<HOME>/Library/LaunchAgents/sub)`、`createFile(<HOME>/.zlogout)` 拒绝；文件系统不变 |
| 符号链接别名 | 同上 | 文件别名、目录别名指进自启动位置的都拒绝 |
| 读不受影响 | 预置 `.zshrc`，extra 根 = HOME | 读模式的 `assertInWorkspace` 不抛；`readFile` 读得到 |
| 兄弟路径 | extra 根 = HOME | `<HOME>/.zshrc.bak`、`<HOME>/Library/Caches/x` 写得成 |
| 反向规则（修复环第 1 轮） | extra 根 = HOME；评审探针的三步 | `rename(<staged>, <HOME>/.config/fish)`（目标尚不存在）、`deletePath(<HOME>/.config/fish)`、`rename(<HOME>/.config/fish, <…>/fish-bak)` 都拒绝；`conf.d/01.fish` 原样、`fish-bak` 不存在 |
| 大小写折叠（修复环第 1 轮） | extra 根 = `<HOME>/.config` | `writeFile(<HOME>/.config/Fish/conf.d/evil.fish)` 在 darwin / win32 上拒绝（linux 上它是另一个目录、写得成）；真实的 `<HOME>/.config/fish/conf.d/` 里没有 `evil.fish` |

`write-grant-tool.test.ts`（前三条纯映射、不碰文件系统；最后一条 HOME 指临时目录；替身只有 `wait` 与 `process.send`）：

| 用例名 | 安排 | 断言 |
|---|---|---|
| 自启动文件（`AutostartWriteError`） | `op` 抛 `new AutostartWriteError('/h/.zshrc')`；替身 `wait` 是 `vi.fn()` | 返回值 `.toBe(PROTECTED_WRITE_HINT)`；`wait` 未调用；`capturedSends` 为空；`op` 恰好执行一次 |
| LaunchAgents 目录形态（`AutostartWriteError`） | 同上，路径换成 `/h/Library/LaunchAgents/x.plist` | 同上 |
| 被包了一层的错误（第 3 轮裁定 2） | `op` 抛 `new Error('apply_patch 失败，已回滚（已应用 0/1 ops）: 自启动位置禁止写入: /h/Library/LaunchAgents/x.plist')` | 同上 |
| 普通越界路径行为不变 | `op` 抛 `<HOME>/Library/Caches/x` 的越界；替身 `wait` 返回 denied | 返回值等于 `formatWriteDeniedResult([<HOME>/Library])`；`wait` 被调用一次；上报的 `dirs` 是 `[<HOME>/Library]` |

`write-grant-file-tools.test.ts` 新增端到端一组（真实 `WorkspaceFS` + 真实 `FileTools` / `ApplyPatchTools`，HOME 指临时目录）——五处写意图预检各有一条接线锁（预检若是读模式，未被授权时抛的是普通越界、照常弹卡，用例就红）：未被授权的 `write_file`（绝对路径、相对路径 `../.zshrc`）/ `edit_file` / `mv`（目标是自启动位置；源是自启动位置）/ `rm` / `apply_patch`，以及没有预检的 `mkdir`，都直接回固定提示、不弹卡、不等待、文件系统不变；已被授权（extra 根 = HOME）的 `write_file` / `rm` / `mv` 的目标端 / `mkdir` / `apply_patch` 回固定提示、文件系统不变；`rm` 指向 `<HOME>/.config/fish`（包含条目 `conf.d` 的父目录，目录形态）——未被授权、以及 extra 根 = `<HOME>/.config`（评审探针的前提）两种形态都回固定提示、目录原样（修复环第 1 轮）；对照——已被授权的 `<HOME>/Library/Caches/x.txt` 写得成。

`office-tools.test.ts` 新增一组 `office_copy × 自启动位置`（HOME 指临时目录；账本走夹具里的真实 store）：未被授权与已被授权（extra 根 = HOME）两种形态下，目标是 `<HOME>/.config/fish/conf.d/evil.fish` → 返回 `PROTECTED_WRITE_HINT`、目标不存在、账本零条目、`wait` 替身未被调用、没有 `write-blocked-report` 上报（修复环第 1 轮）。

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/files/ tests/agent/tools/ tests/sandbox/policy.test.ts tests/sandbox/write-blocked-emit.test.ts`
Expected: FAIL——第 3 轮的 RED 分两段（数字见下面第 3 轮记录）：裁定 2 的部分 3 failed / 1149 passed（文案契约常量未导出、被包一层的单测、已被授权的 `apply_patch`）；删掉越界分支的提前返回而五处预检还是读模式时，七条未授权形态的接线锁红（回到弹卡）。修复环第 1 轮的 RED 是 8 failed / 1152 passed（反向规则四条、折叠两条、`office_copy` 两条，见下面修复环的记录）。第 2 轮的 RED（16 failed / 383 passed）是第 2 轮实现前的形状，留在其记录里。

- [ ] **Step 3: 实现**

`policy.ts` 新增 `isProtectedWritePath`（复用文件里现成的私有 `realpath` 助手）——两条规则（正向：等于条目或在条目之下；反向：是条目的真祖先）加平台条件的大小写折叠（darwin / win32 折，linux 精确）。`workspace-fs.ts` 导出 `AutostartWriteError` 与文案前缀常量 `AUTOSTART_WRITE_DENIED_PREFIX`，`assertInWorkspace` 加写模式，五个写方法传 `{ write: true }`。`file-tools.ts` 的 `write_file` / `edit_file` / `mv`（源与目标）预检、`rm` op 开头新增的显式预检，与 `apply-patch-tools.ts` 路径校验循环的预检，都传 `{ write: true }`（第 3 轮裁定 1）。`office-tools.ts` 的 `office_copy` 目标端预检传 `{ write: true }`、排在读源与记账之前，自己接 `AutostartWriteError` 回固定提示（修复环第 1 轮，发现 3；源端保持读模式）。`write-grant-tool.ts` 的 `runWithWriteGrant` 在 catch 里按类型**或**文案前缘认自启动拒写（裁定 2）并回固定提示；越界分支的提前返回删除（第 3 轮）。`sandbox-write-hint.ts` 去掉首轮的 `isProtectedWritePath`、订正 `splitProtectedWrite` 的 doc。源码读取型锁「判定只住在一处」只限制 `splitProtectedPaths(` 与 `autostartProtectedPaths(` 的调用位置——`isProtectedWritePath` 住在 `policy.ts`（在 ALLOWED 里），`workspace-fs.ts` 只调 `isProtectedWritePath(`，不触犯；锁的 ALLOWED 与扫描逻辑未改，只在该锁的注释里补一句文件写侧的判定住哪里。

- [ ] **Step 4: 变异自证后跑测试确认通过**

修复环第 1 轮的五个形态，各自恰好击中目标断言（数字见下面修复环的记录）：去掉反向规则；去掉大小写折叠；`office_copy` 的预检改回读模式；反向规则丢分隔符边界；只折叠路径一侧。第 3 轮的十一个形态与第 2 轮的七个形态留在各自的记录里。改回来后：

Run: `cd electron && node scripts/test.mjs tests/files/ tests/agent/tools/ tests/sandbox/policy.test.ts tests/sandbox/write-blocked-emit.test.ts`
Expected: PASS，85 文件 / 1160 用例

Run: `cd electron && npx pnpm@9.0.0 typecheck && npx pnpm@9.0.0 lint`
Expected: 退 0

- [ ] **Step 5: 手工 eslint 并提交**

Run: `cd electron && npx pnpm@9.0.0 exec eslint tests/files/workspace-fs.test.ts tests/agent/tools/write-grant-tool.test.ts tests/agent/tools/write-grant-file-tools.test.ts tests/sandbox/policy.test.ts tests/agent/tools/sandbox-write-hint.test.ts tests/agent/tools/office/office-tools.test.ts src/main/sandbox/policy.ts src/main/files/workspace-fs.ts src/main/agent/tools/write-grant-tool.ts src/main/agent/tools/sandbox-write-hint.ts src/main/agent/tools/file-tools.ts src/main/agent/tools/apply-patch-tools.ts src/main/agent/tools/office-tools.ts`
Expected: 0 errors

```bash
git add electron/src/main/sandbox/policy.ts electron/src/main/files/workspace-fs.ts electron/src/main/agent/tools/file-tools.ts electron/src/main/agent/tools/apply-patch-tools.ts electron/src/main/agent/tools/office-tools.ts electron/src/main/agent/tools/write-grant-tool.ts electron/src/main/agent/tools/sandbox-write-hint.ts electron/tests/sandbox/policy.test.ts electron/tests/files/workspace-fs.test.ts electron/tests/agent/tools/write-grant-tool.test.ts electron/tests/agent/tools/write-grant-file-tools.test.ts electron/tests/agent/tools/sandbox-write-hint.test.ts electron/tests/agent/tools/office/office-tools.test.ts
git commit -m "fix(sandbox): 自启动位置判定补反向规则与大小写折叠——rm / mv 包含条目的父目录、大小写变体拼写同样拦住；office_copy 目标端预检改写模式"
```

修复环第 1 轮（2026-12-21）——任务评审用探针坐实两种绕过形态，另有三处小项，控制者裁定一并处理。上面的 Files / Interfaces / Step 1 / Step 3–5 已按实际做法改写。

- **发现 1（祖先目录形态绕过）→ 反向规则**：`isProtectedWritePath` 只判「等于条目或在条目之下」，`~/.config/fish`、`~/.config`、`~/Library`、`~` 都是条目的祖先、判成 false——评审在 `electron/dist` 上用临时 HOME 探过：`deletePath(~/.config/fish)` 与 `rename(~/.config/fish, <ws>/fish-bak)` 都不报错，随后在工作空间里写 `fish-bak/conf.d/evil.fish`、再 `rename(<ws>/fish-bak, ~/.config/fish)` 也不报错，`~/.config/fish/conf.d/evil.fish` 落位，全程无卡、无提示。前提很低：`normalizeGrantDirs` 把 `~/.config/<任何 app>/x` 归并成 `~/.config` 第一级，放行过一次 `~/.config` 就是常驻 extra 根。修法：归一后的 `p` 是某条目的真祖先（`x.startsWith(p + '/')`，按段算）也判命中。bash 侧的 `splitProtectedPaths` 起初不跟（理由是「它是错误文本解析，错误行给的就是条目之下的具体路径」）——这个理由对祖先路径不成立，2026-12-22 复审残留修复 R2 起 bash 侧同跟（设计 B3 末段、B12 第 14 条）；内核端的强制则是同形（2026-12-22 整分支评审 I1 更正：此前写「seatbelt 逐文件 deny」就够，把提示端不需要跟延伸成了内核端不需要跟——只按条目逐条 deny 时「把备好的目录改名到父 / 祖先目录上」落得了位，现已对祖先目录各加一条 literal deny，设计 §5.3 的实现约束四与附录 B 的 B14）；同步锁那张表里的祖先形态输入（`/h`、`/h/Library`）当时相应拿掉、改由「反向规则」那条锁——R2 起放回表里（两侧同答案，且祖先形态两侧都必须真命中）。副作用按裁定接受：`write_file <已存在的这类目录>` 由 EISDIR 变成固定提示，`mkdir ~/.config` 被拒（已存在与不存在两种情形都是，M4 改准）。
- **发现 2（大小写变体拼写）→ 大小写折叠**：`isProtectedWritePath` 是大小写敏感的字符串比较，而归一用的 `fs.realpathSync`（JS 实现）在大小写不敏感卷上保留输入拼写（`.zshrc` 存在时 `realpathSync(~/.ZSHRC)` 返回 `…/.ZSHRC`）——评审探针：extra 根 = `~/.config`，`writeFile(~/.config/Fish/conf.d/evil.fish)` 判成 false、写得成，真实的 `~/.config/fish/conf.d/` 里出现 `evil.fish`。修法：darwin / win32 上两侧按小写折叠后再比（清单条目里 `Library` / `LaunchAgents` 有大写，不能只折一侧），linux 精确比较。对不存在的目标 `realpathSync.native` 取不到盘上拼写，所以折叠是必要的。
- **发现 3（`office_copy`）**：它不在 `runWithWriteGrant` 之内、目标端预检仍是读模式——目标是自启动位置时 `writeFile` 的写模式拦住，但 `recordChangeSafe` 先于 `writeFile` 执行，账本留一条没发生的 create / modify，模型收到的是裸文案。修法：目标端预检改成写模式（源端是读，保持读模式），排在读源与记账之前，命中直接返回 `PROTECTED_WRITE_HINT`——不写账本条目、不弹卡。**做法选「自己 catch」而不是包进 `runWithWriteGrant`**：`office_copy` 从来不为普通越界弹卡，包进去等于给普通越界凭空加上弹卡行为，超出「不弹卡」的裁定；普通越界照旧原样上抛。
- **发现 4、5（随手订正）**：`policy.test.ts` 的头注仍写「两个调用点……`runWithWriteGrant` 的越界分支」，改成只有 `WorkspaceFS` 一处；`write-grant-file-tools.test.ts` 里 `apply_patch` 那条的标题与注释说「被包了一层的错误」，而第 3 轮 M2 证明它走的是类型化那条路，改成只陈述可观察事实。
- **RED / GREEN**：实现前 8 failed / 1152 passed——`policy` 的反向规则与折叠各一条、`workspace-fs` 的反向规则与折叠各一条、e2e `rm` 目录形态两条（未授权、extra 根 = `<HOME>/.config`）、`office_copy` 两条（未授权、已被授权）；实现后裁定点名的集合 85 文件 / 1160 用例全过。
- **变异自证（五个形态，各自恰好击中目标断言；每次从快照还原并 `cmp` 逐字节核对；六个相关测试文件共 127 条）**：M1 去掉反向规则 → 4 条红（`policy` 的反向规则、`workspace-fs` 的反向规则、e2e `rm` 目录形态两条），折叠用例保持绿；M2 去掉大小写折叠 → 在 macOS 上 2 条红（`policy` 的折叠、`workspace-fs` 的折叠）；M3 `office_copy` 的预检改回读模式 → 2 条红；M4 反向规则丢分隔符边界 → `policy` 的反向规则那条红（靠三个按段算的负例 `/h/.config/f`、`/h/L`、`/h/.z`——原有的负例抓不住这个变异）；M5 只折叠路径一侧 → 28 条全红（连 `LaunchAgents` 的基本命中都对不上）。M1 第一次跑时多红了一条折叠用例——同组用例共用临时 HOME，反向规则那条在变异下把 `fish` 真的放了进去、留下 `evil.fish`；两条用例各加一句「开头先清掉 `~/.config/fish`」后重跑，归因干净。
- **回归范围**：裁定点名的集合 85 文件 / 1160 用例全过；先重建 `electron/dist` 再跑 electron 全量——808 个文件（804 过 / 3 跳过 / 1 红）、9613 用例（9593 过 / 19 跳过 / 1 红），唯一的红仍是 `win-process-view.test.ts:482` 那条既有的对检出路径长度脆弱的断言。typecheck / lint 退 0；七个改动文件手工 eslint 0 errors / 0 warnings。全量前后核对真实家目录：`~/.zshrc`（mtime / 大小 / sha256）、`~/.config/fish` 的目录树与文件哈希、`~/Library/LaunchAgents` 的 `ls -la` 逐行一致。
- **提交**：代码一条 `fix(sandbox): 自启动位置判定补反向规则与大小写折叠——rm / mv 包含条目的父目录、大小写变体拼写同样拦住；office_copy 目标端预检改写模式`（`32a46eb7`，七个文件）；计划文档另起一条 `docs:`。

裁定修订（第 3 轮，2026-12-21）——控制者读第 2 轮报告后裁定：五处写意图预检改成写模式、越界分支的提前返回删掉、只留一条路（裁定 1）；映射同时认类型与文案前缀（裁定 2）。上面的 Files / Interfaces / Step 1–5 已按实际做法改写；第 2 轮记录里的「出入 ①②」与「`apply_patch` 已被授权时的文案」「已被授权时的账本孤儿条目」两条连带后果已由本轮处理，留作历史。

- **逐处核对的结论（裁定 1 要求「预检若在同一处也被纯读流程复用，就不要改那一处」）**：
  - `file-tools.ts` `write_file`（原 `:193`）、`edit_file`（原 `:240`）、`mv`（原 `:325-326`，源与目标）的三处（四行）预检只在本工具的写流程里，没有被读流程复用——改。`mv` 的源也算写意图：把自启动文件移走是改动自启动状态，与 `deletePath` 拒绝对齐。
  - `rm` 原先没有自己的预检，第一道检查藏在 `recordDeleteTreeSafe(…, toJournalRelPath(ctx, targetPath))` 里。`toJournalRelPath`（`shared/change-journal.ts:53`）是共享的账本键助手——调用方有 `file-tools` 的五个记账点、`apply-patch-tools` 的三个、`office_copy` 的一个，还有 `runtime-entry.ts:3512` 给 office-pro 插件注入的 `recordFileChange` 回调（插件记自己已做的变更），不是某一处预检——没改它。`rm` 改成在 op 开头加一道显式的写意图预检（排在记账之前）。
  - `apply-patch-tools.ts` 路径校验循环（原 `:83`）只属于 `apply_patch` 这一个写工具，add / update / delete 三种 op 都是对该路径的写——改。同文件其余四处 `assertInWorkspace`（回滚清理、readTracker 键、快照读取、delete op 的存在性检查）都在这道预检之后、不是预检，没改。
  - `file-tools.ts` `read_file`（`:163`，取 readTracker 的键）与 `office-tools.ts` 的四处（两处读、`office_copy` 的源与目标）不在裁定的五处之内、没改。`office_copy` 不经 `runWithWriteGrant`：目标是自启动位置时被写方法拦住（纵深防御），模型收到的是工具错误原文「自启动位置禁止写入: …」而不是固定提示——既有形态，未动。
- **RED / GREEN**：RED 分两段——实现前 3 failed / 1149 passed（裁定 2 的三条）；删掉提前返回、五处预检还是读模式时 7 failed / 52 passed（七条未授权形态的接线锁回到弹卡）。实现后裁定点名的集合 85 文件 / 1152 用例全过。
- **变异自证（十一个形态，各自恰好击中目标断言；每次从快照还原并 `cmp` 逐字节核对；七个相关测试文件共 165 条）**：M1 五处预检一起去掉写模式 → 七条未授权形态的接线锁红（`write_file` 绝对 / 相对、`edit_file`、`mv` 目标 / 源、`rm`、`apply_patch`），已被授权组与 `mkdir` 保持绿——写方法里的写模式检查接住了它们，这就是纵深防御；M1a–f 逐处去掉 → 各自恰好击中对应的接线锁（`write_file` 两条、其余各一条）；M2 映射只认类型 → 「被包了一层」的单测红；M3 映射只认文案前缀 → 全绿（类型化错误的文案恒含前缀，`instanceof` 那一半在行为上冗余，按裁定保留）；M4 文案前缀常量少一个空格 → 文案契约与「错误类型」两条、以及五条按文案正则断言的写用例红（共 7）；M5 去掉 `assertInWorkspace` 里的写模式检查 → 16 条全红（预检与写方法是同一处检查，分不开）。
- **M2 的一个观察**：映射只认类型时 e2e「已被授权的 `apply_patch`」仍是绿的——裁定 1 让路径校验循环在写模式下就抛出原始的类型化错误，裁定 2 针对的「被包了一层」形态在 `apply_patch` 上已不可达。映射仍按裁定两种都认（纵深），单测锁的是映射本身。
- **回归范围**：裁定点名的集合 85 文件 / 1152 用例全过（含走了这五处预检的既有用例：`file-tools.test.ts` / `file-tools-read-gate.test.ts` / `file-tools-cipher.test.ts` / `apply-patch-tools.test.ts` / `journal-*.test.ts` / `office/office-tools.test.ts`）；先重建 `electron/dist` 再跑 electron 全量——808 个文件（804 过 / 3 跳过 / 1 红）、9605 用例（9585 过 / 19 跳过 / 1 红），唯一的红仍是 `win-process-view.test.ts` 那条既有的对检出路径长度脆弱的断言。typecheck / lint 退 0；十一个改动文件手工 eslint 0 errors / 0 warnings。全量前后核对真实家目录：6 个 shell 启动文件的 sha256 与 `~/Library/LaunchAgents` 的目录列表逐行一致，`~/.zshrc` 的 mtime / 大小 / 哈希未变。
- **提交**：代码一条 `refactor(sandbox): 文件写工具的写意图预检改成写模式——自启动位置判定只剩一条路，映射同时认类型与文案前缀`（`a95e7985`，十一个文件）；计划文档另起一条 `docs:`。

裁定修订（第 2 轮，2026-12-21）——控制者读了首轮报告的顾虑 1（已授权的 extra 根之下，文件写工具写自启动位置不报错、无卡无提示、写得成）与顾虑 2（相对路径判不成）后裁定：检查挪到写入之前，落在 `WorkspaceFS` 一处。当时的 Files / Interfaces / Step 1–5 已按那一轮的做法改写、现又被第 3 轮改写；下面的首轮记录留作历史。**注意**：本块里「与裁定的出入」①②（越界分支的提前返回没有删、相对路径按工作空间根解析）与「连带后果」里的 `apply_patch` 文案、账本孤儿条目两条，已被第 3 轮按裁定处理——以上面第 3 轮的记录为准。

- **与裁定的出入（都没自行扩大范围，留给控制者裁定）**：
  - ① **越界分支的提前返回没有删**（裁定第 3 步说它「随之成为死代码」——与仓库现状对不上）：`file-tools.ts` 的 `write_file`（`:193`）/ `edit_file`（`:240`）/ `mv`（`:325-326`）、`rm`（经 `shared/change-journal.ts:54` 的 `toJournalRelPath`）、`apply_patch`（`apply-patch-tools.ts:83` 的路径校验循环）都在调写方法之前先有一道**读模式**的 `assertInWorkspace`（取 readTracker / 账本的键），未被 extra 根覆盖的自启动位置在那里抛普通「路径越界」、到不了写模式的检查。删掉它：e2e「未被授权的 `write_file <HOME>/.zshrc`」回到弹卡（变异 M3，5 条红）。要真的只剩一条路，得把这些读模式预检改成写模式——动的是裁定说「零改动」的调用方，没做。判定函数仍然只有一份（`policy.ts`），只是两个调用点。
  - ② **越界分支的相对路径改按工作空间根解析**（`ctx.workspaceDir`，与 `WorkspaceFS` 同一基准）：不改的话顾虑 2 在未被授权的形态下还在——`WorkspaceFS` 报的是入参原样路径，按 `process.cwd()` 解析判不成（变异 M4）。
  - ③ **HOME 取两种拼写**：裁定写「用 `canonical` 判」——`$HOME` 是符号链接形态时（macOS 的 `os.tmpdir()`、Linux 的 `/home → /data/home`）canonical 是 realpath 形态、清单若只按原样拼写建就对不上。只取原样拼写 → `WorkspaceFS` 的写用例全部漏网（变异 M5a，9 条红）；只取 realpath 拼写 → 越界分支漏网（M5b，3 条红）。
  - ④ **相对路径用例的路径**：裁定写「工作空间建在 `<HOME>/ws`，`writeFile('../../.zshrc')`」——从 `<HOME>/ws` 出发它落在 `<HOME>/../.zshrc`、是 HOME 之外的普通越界；到 `<HOME>/.zshrc` 的相对写法是 `../.zshrc`，用例按后者写。
  - ⑤ **同步锁**：命中规则现在有两份（`splitProtectedPaths` 与 `policy.ts` 的内联——`policy.ts` import 不了 `sandbox-write-hint.ts`，会成环），`policy.test.ts` 加一条对同一批输入断言两者同答案。
  - ⑥ **e2e 的「未授权 mkdir」**：断言分辨不出它经哪条路拿到提示（未被覆盖时越界分支也会判成自启动位置），标题只说可观察的事实；「写模式的检查排在逐根判定之前」由 `workspace-fs.test.ts` 相对路径用例的无 extra 根那半直接断言错误文案。
- **RED / GREEN**：实现前 16 failed / 383 passed（形状见 Step 2）；实现后 27 文件 / 399 用例全过。
- **变异自证（七个形态，各自恰好击中目标断言；每次从快照还原并 `cmp` 逐字节核对）**：M1 去掉写模式检查 → `workspace-fs` 六条写用例 + e2e「已被授权」两条红（8 / 97）；M2 去掉映射 → 类型化错误两条 + e2e「未授权 mkdir」「已被授权」组红（4 / 101）；M3 删掉越界分支的提前返回 → 越界分支三条 + e2e「未授权 `write_file`（绝对 / 相对）」红（5 / 100）；M4 相对路径改回按 cwd 解析 → 相对路径两条红（2 / 103）；M5a HOME 只取原样拼写 → 9 红（`policy` 的符号链接用例、`workspace-fs` 六条、e2e「已被授权」两条）；M5b 只取 realpath 拼写 → 3 红（`policy` 的符号链接用例、e2e「未授权 `write_file`（绝对 / 相对）」）；M6 写模式检查挪到逐根判定之后 → 8 红（命中根即 return，够不着检查）。
- **回归范围**：裁定点名的集合 27 文件 / 399 用例全过；先重建 `electron/dist` 再跑 electron 全量——808 个文件（804 过 / 3 跳过 / 1 红）、9601 用例（9581 过 / 19 跳过 / 1 红），唯一的红是 `tests/sandbox/win-process-view.test.ts › 真实链路：拿 node 顶替 shell 时参数不被接受…`（首轮已在基线上证明是 AGENTS.md 记在案的对检出路径长度脆弱的断言，本轮未碰那个模块）。typecheck / lint 退 0；九个改动文件手工 eslint 0 errors / 0 warnings。全量前后核对真实家目录：6 个 shell 启动文件的 sha256 与 `~/Library/LaunchAgents` 的目录列表逐行一致，`~/.zshrc` 的 mtime / 大小 / 哈希未变。
- **连带后果与已知缺口（探针坐实，全部在临时 HOME 里做、未入库；未自行处理）**：
  - **悬空符号链接绕过**：`<HOME>/alias -> <HOME>/.zlogout`（目标尚不存在）时 `writeFile(<HOME>/alias)` 写得成、`.zlogout` 被创建；经真实 `write_file` 工具同样写得成（`.zlogin` 被创建）。裁定说符号链接形态靠 `canonical` 覆盖——对非悬空别名成立（用例已锁），悬空的不成立：`fs.existsSync` 跟随链接、目标不存在即判「不存在」，最近存在祖先的上溯把它当成普通的不存在路径名跳过，随后 `fs.writeFile` 跟着链接把目标建出来。根因是 `WorkspaceFS` 逃逸防线的既有盲区——对照探针：工作空间内的悬空链接指向工作空间外尚不存在的文件，同样写得成、外部文件被创建（与本轮改动无关）。`ln -s` 一条悬空链接再 `write_file` 即可创建新的自启动文件，建议另行立项修 `canonical` 的上溯（`lstat` 识别悬空链接并解析其目标）。
  - **工作空间落在自启动条目之下**：把 `~/.config/nushell` 这类目录当工作空间打开时，工作空间内的写入也被拒（`writeFile('config.nu')` → `AutostartWriteError`）——检查排在逐根判定之前、不看命中的是哪个根。与 seatbelt 的「自启动 deny 排在全部写 allow 之后」一致，但 `WorkspaceFS` 的写方法还被主进程渲染层 IPC 调（`files/ipc.handlers.ts:78-116`，界面里的新建 / 重命名 / 删除 / 保存），同一道检查对它们也生效。
  - **`apply_patch` 已被授权时的文案**：执行体把 op 阶段的错误包成普通 `Error`（「apply_patch 失败，已回滚（已应用 0/1 ops）: 自启动位置禁止写入: …」），类型化错误到不了 `runWithWriteGrant` 的映射，模型收到的不是固定提示；不变的是不落盘、不弹卡。
  - **已被授权时的账本孤儿条目**：`write_file` / `rm` / `apply_patch` 的账本条目录在写方法抛错之前，会留下一条没发生的变更（由 revert 的 no-op 守卫兜底，与写盘失败同类）。
- **提交**：代码一条 `feat(sandbox): 文件写工具写自启动位置改为写入前拒绝——WorkspaceFS 写模式抛类型化错误，已授权目录与相对路径同样拦住`（`a7dba2a6`，九个文件）；计划文档另起一条 `docs:`。

首轮实施期修订（2026-12-21；其中「命中规则的落法」「已知的环境依赖与局限」①③ 两条已被第 2 轮改写——函数挪到 `policy.ts`、相对路径按工作空间根解析、带真实家目录的用例换成 HOME 指临时目录。以下为首轮当时的记录，留作历史）：

- **命中规则的落法**：`isProtectedWritePath` 不另写一份 `p === x || p.startsWith(x + '/')`——归一后的单条路径装进数组交给 `splitProtectedPaths`、取 `protectedHit`，规则只存在于那一个函数里。两个原语的调用都落在判定模块本体，源码读取型锁「判定只住在一处」照绿（ALLOWED 未改、未放宽），只在该锁的注释里补一句「文件写工具的门控经同模块的 isProtectedWritePath」。
- **行为用例比用例表多断两件事**：前两条除返回值与 `wait` 未调用外，还断 `capturedSends` 长度为 0（不上报 `write-blocked-report`）与 `op` 恰好执行一次（不重执行）——对应 Interfaces 行为里的三件事；第三条另断上报过的 `write-blocked-report` 的 `dirs` 是 `[<home>/Library]`。
- **RED 的形状**：实现前两条单测红在 `isProtectedWritePath is not a function`；两条自启动行为用例红在 `wait.kind`（`Cannot read properties of undefined`）——旧代码对自启动路径已经发出 `write-blocked-report` 并进了等待，坐实旧用例对这条路径零覆盖；「普通越界」那条在旧代码上本来就绿。
- **变异自证（四种形态，各自恰好击中目标断言）**：① 去掉提前返回（Step 4 指定）→ 恰好前两条自启动用例变红、其余 46 条绿；② `isProtectedWritePath` 不归一直接判 → 恰好「`..` 段词法消解」那一条变红；③ 提前返回挪到上报之后 → 恰好前两条变红，且红在「不上报」断言上（`expected [ { …(5) } ] to have a length of +0 but got 1`）——返回值与 `wait` 断言都过，多出来的上报断言是「位置在上报之前」的唯一防线；④ 判定恒真 → 「兄弟路径不命中」单测、新加的「普通越界」用例与既有四条普通越界行为用例共 6 条变红。每次变异后从快照还原并 `cmp` 逐字节核对。
- **回归范围**：Step 4 清单 4 个文件 / 84 用例全过；另跑 `tests/agent/tools`、`tests/sandbox`、`tests/files` 三个目录——110 个文件（107 过 / 2 跳过 / 1 红）、1592 用例（1574 过 / 17 跳过 / 1 红）。唯一的红是 `tests/sandbox/win-process-view.test.ts › 真实链路：拿 node 顶替 shell 时参数不被接受…`：把本任务的两个生产文件退回基线单跑同样红（1 failed / 40 passed），是 AGENTS.md 记在案的对检出路径长度脆弱的断言（received 结尾 `…Electron: bad op`），与本任务无关。typecheck / lint 退 0；两个测试文件手工 eslint 0 errors / 0 warnings。
- **已知的环境依赖与局限（未改需求，留给评审裁定）**：① 带真实家目录的两条行为用例依赖 `~/.zshrc` 是普通文件或不存在、`~/Library` 不是符号链接——归一是 realpath 优先，`.zshrc` 若是指向清单外的符号链接（dotfiles 用户常见），按真实目标判、不命中，用例会在那台机器上红（本机与 CI 的 macOS runner 都满足前提）。② 命中规则里的 `x + '/'` 是 POSIX 分隔符——win32 下文件形态条目（精确相等）命中、目录条目的子路径（反斜杠）不命中；两条 `/h` 字面量单测在 win32 上也不成立（`path.resolve` 带盘符而 `path.join('/h', …)` 不带），与同文件既有 `normalizeGrantDirs` 用例的 `${home}/` 假设同一性质；Windows CI 的单测步骤是 `continue-on-error`，阻塞门禁只有 macOS。③ 相对路径按 `process.cwd()` 归一（`WorkspaceFS` 报的是调用方给的原始路径），与 `normalizeGrantDirs` 同一局限——工作空间在家目录下、模型用 `../.zshrc` 这类相对路径时判不成，会照常弹卡。
- **提交**：代码一条 `feat(sandbox): 文件写工具指向自启动位置时不弹授权卡——直接返回固定提示`（恰四个文件，与 Step 5 一致）；计划文档另起一条 `docs:`。

---

### Task 5: 告知模型——bash 与进程工具的描述

**Files:**
- Modify: `electron/src/main/agent/tools/shell-tools.ts:136-224`
- Modify: `electron/src/main/agent/tools/process-tools.ts:32`、`:59`
- Test: `electron/tests/agent/tools/shell-tool-description.test.ts:70-90`、`electron/tests/agent/tools/process-tools.test.ts:239`

**Interfaces:**
- Consumes: 无
- Produces: `shellToolDescription(platform, detectedShell)` 签名不变；linux 与 darwin 的返回文本自此不同

- [ ] **Step 1: 写失败的测试**

`shell-tool-description.test.ts` 把「posix：沙箱 / 进程语义逐字保留」换成两条逐字锁：

```ts
it('linux：公共段逐字', () => {
  const expected = [
    '在 workspace 根目录执行 shell 命令',
    '（受 OS 沙箱约束：读全盘但凭据目录不可读；能写哪里取决于设置里的「文件写入范围」——「仅工作空间」时只能写 workspace 与临时目录，「整台电脑」时可写绝大多数位置、系统目录与凭据目录除外，命令结果里 sandbox 一行带 /fdw 即为「整台电脑」；网络出站按沙箱设置双态——永久允许（默认）/拒绝）。需要打开网页时用 browser_navigate 等浏览器工具。',
    '默认在前台等待 30s（timeoutMs 可调，最长 120s）；到点还没结束不会杀进程，而是转入后台并返回编号——之后用 bgId 读取它的后续输出与退出状态。不会自行结束的命令（服务、dev server、watch）和已知很耗时的命令，直接传 run_in_background: true。stdout+stderr 每次各截断 10KB。退出码非 0 不抛错。每条命令独立 shell，cd 不持久。',
    'bash 启动的所有进程（含 & 启动的后台进程与转入后台的命令）都在本回合内有效，回合结束时由平台统一回收；要留到后续回合的服务用 process_keep 保留——不要依赖未经保留的后台服务（下回合需重启）。',
    '支持 && 串联；外部程序从 PATH 解析——PATH 已并入用户登录 shell 的工具链目录（如 sdkman、homebrew），出现 command not found 通常确属未安装而非工具链不可见。',
    '环境变量是受限白名单：只传 PATH/HOME 等基础变量，不要依赖 PATH 以外的自定义变量（自设的 API key 等取不到，需要时走专用工具）。',
  ].join('');
  expect(shellToolDescription('linux', null)).toBe(expected);
});

it('darwin：在 linux 文本的基础上多一段 macOS 事实，位置在进程生命周期段之后', () => {
  const darwinFacts = 'macOS 沙箱内 ps、sudo、top 等 setuid 程序与 launchctl 不可用：查自己启动的进程用 process_list，也可以用 pgrep 或 lsof。可以给自己启动的子进程发信号（如 kill $!）；给沙箱外的进程发信号会被拒。自启动位置（LaunchAgents 与 shell 启动文件）不可写，需要改动请交给用户。不能用 osascript 让其它应用替你干活。';
  expect(shellToolDescription('darwin', null)).toBe(shellToolDescription('linux', null).replace('支持 && 串联；', `${darwinFacts}支持 && 串联；`));
});

it('posix 不再有三处与事实不符的说法', () => {
  for (const p of ['linux', 'darwin'] as const) {
    const d = shellToolDescription(p, null);
    expect(d).not.toContain('LaunchServices');
    expect(d).not.toContain('必失败');
    expect(d).not.toContain('仅可写 workspace 与 /tmp');
  }
  expect(shellToolDescription('linux', null)).not.toContain('osascript');
  expect(shellToolDescription('linux', null)).not.toContain('launchctl');
});
```

`process-tools.test.ts` 第 239 行的断言串换成 `'查看自己启动的进程用本工具，比 bash 里的 ps 可靠（macOS 沙箱内 ps 不可用）。'`；同文件新增一条：`process_kill` 的描述含 `'给沙箱外的进程发信号会被拒'`，且不含 `'会被系统拦截（EPERM）'`；同一条用例里另加一行 `expect(def.description).toContain('在 macOS 沙箱内给沙箱外的进程发信号会被拒');`——平台限定语的回归锁（2026-12-21 评审前补：少了限定语，这句话对 Linux 的模型不成立，而上一条子串断言区分不了）。

- [ ] **Step 2: 跑测试确认失败**

Run: `cd electron && node scripts/test.mjs tests/agent/tools/shell-tool-description.test.ts tests/agent/tools/process-tools.test.ts`
Expected: FAIL

- [ ] **Step 3: 改描述**

`shell-tools.ts`：

- `SHELL_DESC_BASE_POSIX_SANDBOX` 换成测试里第二段的原文。
- `SHELL_DESC_BASE_POSIX_PROCESS` 只保留「bash 启动的所有进程…」那一句，删掉其后「沙箱内 ps 与 kill 系统调用被拦截…」一句。
- 新增常量 `SHELL_DESC_DARWIN_FACTS`，内容为测试里 `darwinFacts` 的原文，注释写明四项事实各对应设计 §8.1 的哪一条。
- `shellToolDescription` 的非 win32 分支：darwin 时在 `SHELL_DESC_BASE_POSIX_PROCESS` 之后插入 `SHELL_DESC_DARWIN_FACTS`，linux 不插。

`process-tools.ts`：

- `process_list` 第二句换成 `'查看自己启动的进程用本工具，比 bash 里的 ps 可靠（macOS 沙箱内 ps 不可用）。'`
- `process_kill` 的 `'只允许杀本回合自己启动的进程；沙箱内 bash kill/pkill 会被系统拦截（EPERM），关自己的服务一律用本工具。'` 换成 `'只允许杀本回合自己启动的进程；关自己的服务优先用本工具（按端口整组关闭最稳）。bash 里也可以给自己启动的子进程发信号，但在 macOS 沙箱内给沙箱外的进程发信号会被拒。'`

- [ ] **Step 4: 跑测试确认通过**

Run: `cd electron && node scripts/test.mjs tests/agent/tools/ tests/agent/runtime-sandbox-probe-wiring.test.ts`
Expected: PASS（`shell-tools.test.ts`、`shell-background.test.ts` 等文件里若有逐字引用旧描述的断言，一并改成新事实）

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/agent/tools/shell-tools.ts electron/src/main/agent/tools/process-tools.ts electron/tests/agent/tools/shell-tool-description.test.ts electron/tests/agent/tools/process-tools.test.ts
git commit -m "feat(tools): bash 与进程工具描述改为陈述事实——写域随设置、按平台区分 ps 与信号、自启动位置与 Apple Events"
```

---

### Task 6: 文档与账本

**Files:**
- Modify: `AGENTS.md`（项目概述、架构关键点、常见陷阱、关键文档四处）
- Modify: `docs/specs/2026-09-10-shell-tools-os-sandbox-design.md`（稿顶加注与 §5.3 就地加注）
- Modify: `docs/specs/2026-11-05-sandbox-full-disk-write-design.md`（稿顶加注与 §7 第 1 条就地加注）
- Modify: `CHANGELOG.md`（「未发布」下新增一个小节，放在最前）
- Modify: `docs/specs/2026-12-19-sandbox-default-allow-core-deny-design.md`（执行期加项：附录 B「实施期修订（2026-12-21）」——执行期补立的 Task 4b 与若干裁定；稿顶状态行加索引，§5.3 / §9 / §12 / §13 各加一句指向）
- Modify: `docs/plans/2026-12-20-sandbox-default-allow-core-deny.md`（本任务自己的 Files 与 Step 同步；Task 2、Task 3 的两处正文按台账指针订正）

- [ ] **Step 1: 三处就地加注**

- `2026-09-10-shell-tools-os-sandbox-design.md`：稿顶状态行下加一行「**2026-12-21 加注**：§5.3 的 Seatbelt 剖面（deny default 加允许清单）自 `docs/specs/2026-12-19-sandbox-default-allow-core-deny-design.md` 起被取代，现行剖面以该设计为准；本文其余章节（探测、三态决策、写授权、Windows 路径）不变」。§5.3 标题下重复一句指向。（实施期追加：§5.6 里 Seatbelt「网络关时无 allow 行、靠 deny default 兜底」的那半句随剖面一起变，稿顶加注与 §5.6 各带一句。）
- `2026-11-05-sandbox-full-disk-write-design.md`：稿顶加同样的指向；§7 第 1 条（「全盘可写的固有代价：`~/Library/LaunchAgents` 等…不另做子目录排除」）末尾加「自「默认放行、只拒核心」起（2026-12-21 实施）自启动位置在两种写域下都拒写，见上述设计的 §5.3」。（实施期追加：稿顶加注另记两件事——full-disk 分支不再有全盘 allow 行、写域清单不变；§2 的凭据读遮蔽清单里的 `~/.docker` 不再屏蔽。）

- [ ] **Step 2: `CHANGELOG.md`**

在「## [未发布]」下新增小节「沙箱默认放行、只拒核心」，照既有小节的体例：一句依据（设计与计划路径）、`### 改动` 与 `### 防线` 两组条目。条目要点：profile 倒成默认放行；四条核心逐条；GPU 与硬件编码等能力可用；Docker 默认可用与其代价；`ps` / `sudo` / `launchctl` 仍不可用；工具描述改四处；原则锁、行为锁、自启动不弹卡的锁；Linux 只去 `~/.docker` 遮蔽。

- [ ] **Step 3: `AGENTS.md`**

- 项目概述：新增一条「沙箱默认放行、只拒核心（2026-12-19 设计，分支 `feat/sandbox-default-allow-core-deny`）」，体例照相邻条目——取舍一句话、依据与计划路径、要点、反目标；门禁数字留到任务 7 回填。
- 架构关键点：新增一条，写清四条核心、profile 的四条顺序约束、Apple Events 拒绝、Docker 裁定与代价、seatbelt 固有不可用项、Linux 两处留后续。
- 常见陷阱：新增三行——「`(deny signal (target others))` 无效，必须先 `(deny signal)` 再放行三个目标」「`(allow default)` 下 setuid 程序与 launchctl 仍不可用」「写域不管 UNIX 套接字：confined 下 Docker 套接字照样可达」。（执行期追加，见文末「实施期修订」：另补三行——「electron 的单元测试护栏不重定向 HOME」「`fs.realpathSync` 在大小写不敏感卷上保留输入拼写」「文件写工具不套 OS 沙箱」；并把「测试写进真实钥匙串」一行里不准确的「护栏环境（HOME 重定向）」就地改准。）
- 关键文档：设计与计划各加一条。

- [ ] **Step 4: 提交**

```bash
# 原稿是一条提交；实际按文件分三条（见下方「实施期修订」的「提交」，2026-12-22 改写）：
git add docs/specs/2026-09-10-shell-tools-os-sandbox-design.md docs/specs/2026-11-05-sandbox-full-disk-write-design.md docs/specs/2026-12-19-sandbox-default-allow-core-deny-design.md docs/plans/2026-12-20-sandbox-default-allow-core-deny.md
git commit -m "docs: 沙箱默认放行只拒核心——旧设计就地加注、设计附录 B（实施期修订 B1–B13）与计划同步"
git add CHANGELOG.md
git commit -m "docs: 沙箱默认放行只拒核心——CHANGELOG 研发账本（改动与防线，门禁数字留待任务 7 回填）"
git add AGENTS.md
git commit -m "docs: 沙箱默认放行只拒核心——AGENTS.md 条目（项目概述 / 架构关键点 / 常见陷阱六行 / 关键文档）"
```

实施期修订（2026-12-21，控制者派单时加项与订正）：

- **范围加一项——设计文档的附录 B**：执行期补立了 Task 4b（文件写工具不套 OS 沙箱、`WorkspaceFS` 写模式、`AutostartWriteError`、反向规则、大小写折叠、`office_copy`）与若干裁定（`protectedOnly` 的沙箱化 tag 条件、判定收敛成 `splitProtectedWrite`、原则锁白名单、`process_kill` 的平台限定），设计正文只写到 bash 那条链的两条实现约束——规格是权威、不能落后于实现。给设计文档加「附录 B：实施期修订（2026-12-21）」，逐条（B1–B13）写改了什么、为什么、落在哪；稿顶状态行加索引，§5.3（实现约束三）、§9（补立的消费面）、§12（执行期发现的已知限制指向 B12）、§13（定稿指向 B11）各加一句指向。上面的 Files 已同步。
- **常见陷阱多补三行**（都是这次执行里踩到或坐实的）：electron 的单元测试护栏不重定向 HOME（只隔离 `AP_USER_DATA_DIR`——`tests/setup/`、`vitest.config.ts`、`scripts/test.mjs` 都不改 HOME，拿家目录路径做写入类测试必须在测试内把 HOME 指到临时目录）；`fs.realpathSync`（JS 实现）在大小写不敏感卷上保留输入拼写（拿它的结果做大小写敏感的字符串比较在 macOS 默认文件系统上失效——要么折叠，要么换判法）；文件写工具不套 OS 沙箱（`WorkspaceFS` 加授权卡就是它们的全部防线，bash 那边的 seatbelt 规则对它们不生效——给 bash 加「核心」类的拒绝时要单独看文件写工具这边）。另把「测试写进真实钥匙串」一行里不准确的「护栏环境（HOME 重定向）」就地改准。
- **Step 1 的日期**：加注日期由 12-20 改为 12-21（加注与实现都发生在 12-21）；「2026-12-20 起…拒写」改为不绑定日期的说法。旧设计里随剖面一起变的另外两处表述（09-10 §5.6 的 Seatbelt 网络规则、11-05 §2 的 `~/.docker` 读屏蔽）一并加注。
- **提交**：不按 Step 4 的一条，按文件分三条 `docs:` 提交——`5a681d95`（旧设计加注 + 设计附录 B + 本计划的同步）/ `2d2bf183`（`CHANGELOG.md`）/ `e9b452dd`（`AGENTS.md`）；其后的评审修复另有两条 `docs:`（`b54c6f9c`、`27d1a59a`），任务 6 合计五条。上面 Step 4 的命令已按实际改写。
- **门禁数字与验收结论不写**，留任务 7 回填；`AGENTS.md` 项目概述那条里写明「全量门禁与隔离真机验收尚未执行」。

---

### Task 7: 全量门禁与隔离真机验收

**Files:**
- Modify: `docs/specs/2026-12-19-sandbox-default-allow-core-deny-design.md`（§12 回填）
- Modify: `AGENTS.md`（门禁数字）
- Modify: `.omo/feature-matrices/2026-12-19-sandbox-default-allow-core-deny.md`（W5 回填；gitignored）

- [x] **Step 1: 全量门禁**

Run: `cd electron && npx pnpm@9.0.0 build && npx pnpm@9.0.0 typecheck && npx pnpm@9.0.0 lint`
Expected: 退 0

Run: `cd electron && node scripts/test.mjs`，跑完再 `cd ../renderer && npx pnpm@9.0.0 vitest run`（依次，不并行，命令后面不加参数）
Expected: 零失败；记下两个汇总行的文件数与用例数

Run: `sqlite3 'file:'"$HOME"'/.momo-studio/state.db?immutable=1' "SELECT name FROM workspaces"`
Expected: 与跑前一致，没有测试夹具名

- [x] **Step 2: 隔离真机验收**

用 `momo-acceptance` 技能，隔离实例、构建产物直启。按设计 §11 的六个锚点执行并留证据；探针用 `/private/var/folders/g0/0vb8n78d4v18wstl_tk1gsw40000gn/T/opencode/sb-probe/` 下的 `sbdeep`（GPU 与硬件编码）与 `docker` 五条命令。第 6 锚点回答两个未证实的点：沙箱内 `open -a` 能否真的启动应用；`osascript` 向其它应用发事件是否被拒、被拒时弹不弹系统授权框。

- [x] **Step 3: 回填**

设计 §12 按第 6 锚点的结论改写 `open` 与 Apple Events 两条（执行期发现的其余已知限制已由 Task 6 记进设计附录 B 的 B12、§12 末尾有指向，不必重复回填）；矩阵每格填证据（测试名或报告路径），没有证据的写「待验证」（W2 补 Task 4b 的消费面——台账的指针只点了 `agent/tools/write-grant-tool.ts`，实际还有 `files/workspace-fs.ts`、`agent/tools/file-tools.ts`、`apply-patch-tools.ts`、`office-tools.ts` 与 `sandbox/policy.ts` 的 `isProtectedWritePath`，见设计附录 B 的 B1）；`AGENTS.md` 项目概述那条补上门禁数字与验收结论。

- [x] **Step 4: 提交**

```bash
git add docs/specs/2026-12-19-sandbox-default-allow-core-deny-design.md AGENTS.md
git commit -m "docs: 沙箱默认放行——门禁取数与真机验收结论回填"
```

实施期修订（2026-12-21 / 22，三段执行的结果与控制者裁定；上面的 Step 1–4 已勾）：

- **分三段派**（台账的 Ruling 行）：7a 全量门禁取数（机械）、7b 隔离真机验收（`momo-acceptance`，上下文重）、7c 回填——单个子代理扛完门禁（二十分钟以上的命令输出）加验收容易耗尽上下文，代价是多两次派单；一次评审覆盖三段的全部提交。
- **Step 1（7a）**：在 `27d1a59a` 上取数（2026-12-21，先重建 `electron/dist`，两个 workspace 依次各跑一遍）。build / typecheck / lint 退 0；electron 808 文件 / 9616 用例〔804 文件 / 9596 用例通过，**1 文件 / 1 用例失败**——`tests/sandbox/win-process-view.test.ts › 真实链路：拿 node 顶替 shell 时参数不被接受…`，深路径检出里对路径长度脆弱的断言而非回归（单跑 3/3 同一断言，测试与实现相对 main 逐字相同），3 文件 / 19 用例为平台条件跳过；较 main（807 / 9541）多 1 文件 / 75 用例〕；renderer 316 文件 / 5292 用例全绿〔本分支不涉及 renderer 源码〕；改动 / 新增的 16 个 electron 测试文件手工 eslint 0 errors / 0 warnings；真实库 `immutable` 只读核对三次一致（5 个工作空间、无夹具名）。与 Expected 的出入：「零失败」没有达成——唯一的失败是基线既有的那条，照实记、未修；typecheck / lint 实际在根目录各跑一次（`pnpm -r` 覆盖两个 workspace，比原命令的「在 electron 目录下跑」范围大），任务书原命令另原样补跑一遍留证。取数报告 `.superpowers/sdd/2026-12-20-sandbox-default-allow-core-deny/task-7a-report.md`（gitignored）。
- **Step 2（7b）**：隔离实例 + mock 模型、构建产物直启；pass 17 / fail 1 / n-a 1（共 19；设计 §11 六个锚点零 fail）。报告 `.omo/qa-reports/2026-12-21-sandbox-default-allow-core-deny/report.md`（gitignored）；逐锚点的结论回填在设计 §11。要点：
  - 整台电脑写域沙箱内 `sbdeep` 八项全 OK（Metal 设备 / Metal 计算 / Metal 离屏渲染 / VideoToolbox H.264 与 HEVC 硬件编码 / H.264 软件编码 / `AVAssetWriter` 端到端 / `AVAssetReader` 解码），默认写域下同样八项全 OK；Docker 默认可用（`docker ps` / `docker context ls` 零 WARNING，`docker build` 弹一次卡放行后成功）；两种写域下 bash 与 `write_file` 都写不进 `~/.zshrc`、带固定提示、不弹卡、哈希未变；断网 / 恢复生效；写授权卡、撤销、两个设置开关与改前一致（依据是相关文件相对 main 零改动加运行时行为与既有实现吻合，没有在 main 上并排实跑）；真机 bash 描述 911 字、darwin 段在 linux 段不在；工具面板说明条明暗两主题不压页脚（该弹窗定高，bash 这条说明恒为内滚形态）。
  - 锚点 6：沙箱内 `open -a` **能**启动应用（TextEdit 由 LaunchServices 在沙箱外拉起；`osascript` 的 `tell application` 自动拉起同理）——沙箱外执行的一条现成通路、main 既有，是否拦截**待负责人定**；`(deny appleevent-send)` 有效（内核日志 `deny(1) appleevent-send`），被拒发生在 TCC 之前、按日志旁证没有系统授权框（未直接目视，T14 记 n-a）。
  - **D1（P2，main 既有，非本分支引入；台账裁定不在本分支修）**：非写入的 `Operation not permitted`（`kill -0 <沙箱外 pid>` / `ps`）被既有的写拦截检测（按签名）当成写越界，误弹「请求写入 `/dev`」的授权卡——默认写域下回合挂起到用户处置、点拒绝后真实输出被整段替换；整台电脑写域下结果正常返回但多一张孤儿卡（迟到兜底用写死的 `seatbelt/x`）。本分支把「`ps` 不可用 / 信号被拒」写进了工具描述，更容易被踩到（**推断，未测**）。记入设计 §12 / 附录 B 的 B12 与下方延后项。
  - **D2（P3，main 既有）**：设置页「已允许写入的位置」不列授权卡放行的目录（卡放的是会话级授权）。记入已知限制与下方延后项。
  - 与设计 §11 的出入（如实记）：存量场景用的是隔离实例里的新建工作空间，不是负责人真实的「视频生成测试」工作空间（真实库红线）。
- **Step 3（7c）**：设计稿顶状态改成「已实施」；§11 六个锚点下逐条写验收结论，§12 改写 `open` 与 Apple Events 两条、补 D1 / D2；§5.6 与 §8.1 第 2 条里「没有测 / 未证实」的两处说法补上验收结论（指向 §12），§9 末句改准（矩阵 W2 的行已补）；附录 B 的 B8 计数改准（并入本任务的评审遗留小项）、B12 补验收结论、B13 更新待办、末尾记门禁数字；`AGENTS.md` 回填项目概述那条（门禁、验收结论与「待」清单）；架构关键点那条 ⑥ 补沙箱化 tag 条件落在各自入口的半句（并入的评审遗留小项），另把同条里随验收过时的三处说法改准（② 的「GPU 与硬件编码的真机实测待验收」、③ 的「证据是 profile 锁加主机验收」、末尾「待：全量门禁与隔离真机验收（计划 Task 7）」与 `open` 一项，已知限制里补 `open` 与 D1 / D2）；常见陷阱的门禁数字长清单追加一条；关键文档里的设计一行改准；`CHANGELOG.md` 回填；消费面矩阵 W5 回填证据、W2 补 Task 4b 的消费面行（矩阵 gitignored，不进提交）；本计划 Task 3 实施期修订里「每条规则都有依赖它的用例」一句按 B8 订正后的口径同步。
- **Step 4**：提交范围比原稿多本计划与 `CHANGELOG.md`（同一条 `docs:` 提交）。
- **修复波之后的门禁（最终回填，2026-12-22）**：整分支评审修复波、跟进（A10 / A11）与残留修复（R1–R4）之后，全量门禁在 `8f7fd114` 上取数——最终产品代码 `98e5c059`，其后只有测试、注释与文档；先重建 `electron/dist`，两个 workspace 依次各跑一遍。数字见设计附录 B 末尾（electron 808 文件 / 9660 用例，1 失败仍是那条深路径断言、非回归；renderer 316 文件 / 5292 用例全绿）；修复波之后没有重做隔离真机验收。

---

## 延后项（不在本计划处理）

- **主进程迟到兜底不看写域**：`write-blocked-emit.ts` 的 `inspectEventBatch` 用写死的 `seatbelt/x` 调 `detectWriteBlocked`。full-disk 下读遮蔽的 EPERM（如 `ls ~/.ssh`）理论上也会经这条兜底弹卡。这是改动前就有的行为，本计划只让自启动位置绕开它。隔离真机验收的 T18 在非写入的 EPERM 上实测到了它（整台电脑写域下多一张孤儿卡），见下面的 D1。
- **Linux 三处未对齐**：设备节点用 `--dev /dev` 最小集（用不了 `/dev/dri` 下的 GPU）；full-disk 下没有自启动保护；`buildBwrapArgs` 忽略 `protectedWritePaths`（2026-12-22 整分支评审 M3，读码推断、无 Linux 实机——默认写域下用户授权过 `~/.config` 或 `~` 后 bash 能写 `~/.config/fish/*`，而文件写侧在同一台机器上受保护，两侧不一致）。都要在 Linux 实机或 CI 上验证后再做。
- **`open` / LaunchServices 能在沙箱内启动应用**（2026-12-21 隔离真机验收 T12 证实；原「`open` 与 LaunchServices」一条的验收结论）：沙箱内 `open -a` 能启动应用——LaunchServices 在沙箱外拉起，应用不在沙箱里运行；`osascript` 的 `tell application` 自动拉起同理。沙箱外执行的一条现成通路、main 既有。是否拦截**待负责人定**（另行立项）。
- **D1：按签名的写拦截检测误弹授权卡**（验收 T18，P2，main 既有；设计 §12 与附录 B 的 B12）：非写入的 `Operation not permitted`（`kill -0 <沙箱外 pid>` / `ps`）被 `detectWriteBlocked` 当成写越界——默认写域下回合挂起到用户处置、拒绝后真实输出被整段替换；整台电脑写域下多一张孤儿卡（迟到兜底，与第一条同源）。本分支把「`ps` 不可用 / 给沙箱外发信号被拒」写进了工具描述，这类输出更容易出现（**推断，未测**；「在 main 上误弹只会更多」同样是读码推断）。立项方向（验收报告的建议）：签名收窄到文件写入形态（`<路径>: Operation not permitted` 且路径能定位），或排除 `kill` / `ps` / `exec` 类的 EPERM 文案；迟到兜底与子进程侧的 tag 口径统一。
- **D2：设置页不列授权卡放行的目录**（验收 T10，P3，main 既有；设计 §12）：授权卡放的是会话级授权、列表只读工作空间级，产品界面没有写工作空间级授权的入口，这一节对真实用户恒为「暂无额外允许的位置」。立项时决定「允许本会话」要不要落成工作空间级授权、或把这一节与说明文案对齐。
- **钥匙串经 securityd 可查**（`mach-lookup` 全放行）：既有已知边界，要堵需给系统服务列白名单，另行立项。

## 执行台账

`.superpowers/sdd/2026-12-20-sandbox-default-allow-core-deny/progress.md`（gitignored；目录名随计划文件；执行期修订记在计划文末）。

## 终审分诊结论（2026-12-22）

整分支评审（`deed6755..de0a6a85`，0 Critical / 5 Important / 9 Minor；报告、裁定与实现者报告都在 `.superpowers/sdd/2026-12-20-sandbox-default-allow-core-deny/`，gitignored）的发现与延后小项的去向。**合并前必须修的五条**（台账 78、91、144、162、220）与新发现的 I1（目录改名落位）、I2（悬空符号链接）、M2（NFD 拼写）**都已在修复波处理**；控制者读修复波报告后裁定并入的两项（A10 bash 侧 NFC 归一化、A11 Node 形态报错行的误提取）也已处理（提交与做法见设计附录 B 的 B14），不进表；评审分诊里「撤销」的 24 条也不进表。残留修复的定点复验（2026-12-22）：4 条全部 ADDRESSED、没有新的 Critical / Important，留下的 2 条 parked Minor 与几条范围外观察见表里「残留修复」开头的六行（复验判为都不承重；其中 bash 侧大小写变体一行的一个子情形——条目本身的大小写变体在默认写域下是一张放不开的卡、整台电脑写域下不附提示且迟到兜底可能另推一张孤儿卡——已由控制者用纯函数核过，记为已知限制，见设计 B12 第 22 条）。仍开放的：

| 仍开放的小项（台账行号） | 去向 |
|---|---|
| 52：「不做存在性过滤」的锁依赖机器的家目录（`HOME` 指空临时目录即确定） | 另行立项（低价值，一行可闭） |
| 109 / 118：full-disk 下后台命令结束后的读取不附固定提示 | 设计附录 B 的 B12 第 1 条 |
| 110 / 122：路径提取器认不出的写法仍弹授权卡 | 设计 B12 第 2 条 |
| 119：运行中读取的 `BG_RUNNING_WRITE_HINT` 文案与设计相反 | 设计 B12 第 4 条 |
| 120：子进程与主进程的提取口径不同 | 设计 B12 第 3 条 |
| 139 / 158（win32 半句）：`x + '/'` 命中规则对反斜杠子路径不成立、清单没有 Windows 条目 | 设计 B12 第 7 条 |
| 156：`runWithWriteGrant` 映射里 `instanceof` 的那一半没有牙 | 设计 B2（行为上冗余、纵深保留） |
| 176：bash 描述没提「写到其它位置会先弹授权卡、放行后自动重试」 | 另行立项（描述改动；运行期由 `WRITE_BLOCKED_HINT` 补上） |
| 修复波新记：cargo / rustup 形态的报错行（`error: Permission denied (os error 13)`）把 `error` 当成相对路径多提一个 `<cwd>/error`（Node 形态的同类误提取已随修复波 A11 修掉） | 另行立项（设计 B12 第 17 条） |
| 修复波新记：写工具「检查 → 写入」之间换链接的竞态（TOCTOU） | 另行立项（设计 B12 第 15 条） |
| 修复波新记：win32 不启用悬空链接的解析 | 另行立项（设计 B12 第 16 条） |
| 修复波新记：祖先目录 literal deny 的代价——没有 `~/.config` 时沙箱内建不了它，对家目录自身设属性的工具报错 | 设计 B12 第 14 条（已知误伤；是否放宽待负责人） |
| 残留修复定点复验（parked Minor）：同步锁在 `/` 上两侧答案不同——bash 侧 `splitProtectedPaths` 的反向规则在 `folded = '/'` 时拼出 `//`、永不命中，文件写侧 `isProtectedWritePath` 对 `/` 回 true；bash 通道实际到不了（`PATH_TOKEN` 提不出裸 `/`） | 另行立项候选（设计 B12 第 18 条） |
| 残留修复定点复验（parked Minor）：`tests/sandbox/policy.test.ts` 新增的「祖先形态两侧都必须真命中」是无条件断言，win32 上会红（与同文件既有的反向规则用例同性质，B12 第 7 条的 `'/'` 分隔符问题；checks.yml 的 Windows 测试步骤 `continue-on-error`，不阻塞） | 随设计 B12 第 7 条一并处置（B12 第 19 条） |
| 残留修复复验的范围外观察：反向规则不收上界——home 的父目录 `/Users` 两侧都判成条目的祖先，bash 侧 `chmod 755 /Users` 被拒后附自启动提示而不是弹卡（修前那张卡在真实权限下同样放不开，行为没有变差，提示文案对 `/Users` 不贴切） | 记为已知（设计 B12 第 20 条）；要收上界则另行立项候选 |
| 残留修复复验的范围外观察：`mv ~/.config ~/.config.bak` 这种「源是祖先、目的地是普通路径」的双路径行仍弹一张卡（按路径提取分不出哪一端失败；条目作源的形态修前就是这样） | 另行立项候选（设计 B12 第 21 条） |
| 残留修复复验的范围外观察：bash 侧的大小写变体（`mkdir ~/.CONFIG/x`）不折叠——提示层判成普通越界、弹卡且放得开（内核侧对自启动条目的大小写变体是拒的，见设计 B3 / M9）；「两侧同一判法」在大小写上还不对称。**已核**（2026-12-22，控制者用 `electron/dist` 里的真实实现做纯函数核对，没有做真内核的端到端）：条目本身的大小写变体（`touch ~/.ZSHRC`）提示层认不出、按普通越界处理——默认写域下一张放不开的卡（放行后的 allow 排在条目 deny 之前、仍 EPERM，空转到轮次上限）；整台电脑写域下不附提示，迟到兜底可能另推一张孤儿卡（与 D1 的整台电脑写域半边同一机制，设计 B12 第 9 条）；前提是 agent 用了条目的大小写变体拼写，现实面窄 | 已知限制、另行立项候选（设计 B12 第 22 条；修法方向是 bash 侧 `splitProtectedPaths` 比较前也做大小写折叠——与文件写侧 `isProtectedWritePath` 在 darwin / win32 上的折叠同一判法，不在本分支做） |
| 残留修复复验的范围外观察：`run_js` 通道自 R1 起不再把 argv 当命令文本——脚本文本里以绝对路径字面量写目标、又自己吞掉异常只打印 `EPERM` 字样的极窄形态不再有提示（此前恰好靠兜底扫描才有；`homedir() + '/.zshrc'` 这类常见写法修前修后都不依赖它） | 另行立项候选（设计 B12 第 23 条） |
| 待负责人定（不是小项，列在这里免得漏）：`open` / LaunchServices（含 `open x.command`）；D1 / D2 是否立项；自启动清单完整性；PATH 目录是否纳入；`(allow default)` 新开的 `iokit-open` / `sysctl-write` / `mach-priv-task-port` | 设计 §12 与 B13 |
