# 沙箱自启动保护清单扩充（fish functions / completions、curlrc、inputrc）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把 `~/.config/fish/functions`、`~/.config/fish/completions`、`~/.curlrc`、`~/.inputrc` 加入沙箱自启动保护清单（18 → 22 条），让 macOS 沙箱（两种写域）、bash 写提示剔除与文件写工具同时覆盖，祖先目录派生仍为 4 条，其余路径与非目标行为不变。

**Architecture:** 只改 `electron/src/main/sandbox/policy.ts` 的 `autostartProtectedPaths` 一处清单；`renderSeatbeltProfile`、`splitProtectedWrite`、`isProtectedWritePath` 都动态读取该函数，零逻辑改动。测试补清单锁、同步锁、真实 seatbelt 行为锁与文件写侧回归锁；文档同步设计稿 §5.3 / B13、AGENTS、CHANGELOG 与消费面矩阵。

**Tech Stack:** TypeScript strict、Electron 主进程、vitest（经 `electron/scripts/test.mjs`，不裸跑 vitest）、macOS `/usr/bin/sandbox-exec` 真实行为锁。

**Spec:** `docs/specs/2026-12-26-sandbox-autostart-list-expand-design.md`

## Global Constraints

- 所有代码注释、文档使用中文；标识符英文；TypeScript strict，禁 `any` / `@ts-ignore` / `as any`。
- 不改版本号（`package.json` 三处不动；特性 / 修复提交不动版本号），不加迁移，不动内置 YAML。
- 只改这份清单及其测试与文档；不改 `~/.gitconfig`、`~/.docker/config.json`、PATH 目录、`.git/hooks`、Linux 侧。
- 测试期望值一律 `path.join` 构造（Windows CI 也跑这套件）；不 mock `process.platform`。
- electron 测试一律 `cd electron && node scripts/test.mjs <文件>`；全量/定向都先 `export PATH=/Users/stbearangel/.nvm/versions/node/v24.14.1/bin:$PATH`。
- 版本纪律：一个提交只含一种类型（`feat:` / `test:` / `docs:`），中文 Conventional Commit。
- 不碰真实库 / 真实家目录（`seatbelt-behavior` 自己的临时 HOME 重定向；跑前跑后不写真实 `~/.zshrc` 等）；不动真实钥匙串。

## Review Focus

1. **非目标路径保持可写**：`~/.gitconfig`、`~/.docker/config.json`、fish 下非受保护子目录、`.curlrc.bak` / `.inputrc.bak` 不该被误伤——`seatbelt-behavior` 零误伤对照（full-disk）与 `WorkspaceFS` 阳性对照各锁一条。
2. **祖先目录不误伤**：新增条目都在既有 `~` / `~/.config/fish` 之下，`autostartProtectedAncestorDirs` 仍须恰为 `~`、`~/Library`、`~/.config`、`~/.config/fish` 四条；`~/.config/fish/momo-newdir` 这类普通子目录仍要能建（原零误伤对照里的 `~/.config/fish/functions` 必须换掉）。
3. **不存在的路径也要挡「创建它」**：四个新条目在测试临时 HOME 里大多不存在；`~/.curlrc` / `~/.inputrc` 写入与 fish 两个目录 `mkdir` 都必须被拒且目标不出现。
4. **两侧同答案**：bash 提示剔除（`splitProtectedPaths`）与文件写侧（`isProtectedWritePath`）对 4 个新条目与它们的邻居形态一致；`decideWriteBlock` 对新条目只判 `protectedOnly`（不弹卡）。
5. **既有失败不误判**：`seatbelt-behavior.darwin.test.ts` 当前基线有一条环境级既有失败（`允许：同一探针应用被拉起（标记文件出现）`，`_LSOpenURLsWithCompletionHandler() failed with error -10669`，与本分支无关）；定向运行要如实记录它，不修无关测试；新增 / 修改的用例须全部通过。

---

### Task 1: 清单扩充与 policy 单元锁

**Files:**
- Modify: `electron/src/main/sandbox/policy.ts:64-91`
- Test: `electron/tests/sandbox/policy.test.ts:42-59`、`232-275`（同步锁表）

**Interfaces:**
- Consumes: 无。
- Produces: `autostartProtectedPaths(home: string): string[]` 返回 22 条（顺序：`Library/LaunchAgents` → zsh 5 文件 → bash 4 文件 → `.kshrc` → tcsh/csh 3 文件 → fish `config.fish`、`conf.d`、`functions`、`completions` → `.curlrc`、`.inputrc` → `.xonshrc` → `.config/nushell`）；`autostartProtectedAncestorDirs(home)` 结果仍为 4 条。

- [ ] **Step 1: 先改测试（预期红）**

`electron/tests/sandbox/policy.test.ts`：把 `it('autostartProtectedPaths：固定超集 18 条、顺序锁定'` 改为 `22 条`；`expected` 数组按新顺序插入 4 行：

```ts
      ['.config', 'fish', 'config.fish'], ['.config', 'fish', 'conf.d'],
      ['.config', 'fish', 'functions'], ['.config', 'fish', 'completions'],
      ['.curlrc'], ['.inputrc'],
      ['.xonshrc'],
      ['.config', 'nushell'],
```

同步锁 `rel` 数组（约 235 行）补输入：

```ts
        // 等于条目（文件与目录条目）——2026-12-26 扩充
        '.curlrc', '.inputrc', '.config/fish/functions', '.config/fish/completions',
        // 在条目之下
        '.config/fish/functions/x.fish', '.config/fish/completions/x.fish',
        // 与条目无关（邻居）
        '.curlrc.bak', '.inputrc.bak', '.config/fish/momo-newdir',
```

祖先测试不改（期望仍为 `~`、`~/Library`、`~/.config`、`~/.config/fish` 四条；循环断言会自动覆盖新条目的祖先）。

- [ ] **Step 2: 运行测试，确认失败**

Run: `cd electron && node scripts/test.mjs tests/sandbox/policy.test.ts`
Expected: FAIL —— `autostartProtectedPaths` 实际 18 条，缺 `.config/fish/functions` 等 4 条；同步锁对新条目的 `protectedHit` 为 false（两侧同 false 时「应命中」断言仍按各自普通用例检查？同步锁里没有对「等于条目」的单独真值断言，主要红在清单长度锁）。

- [ ] **Step 3: 在 `policy.ts` 的 `autostartProtectedPaths` 中加 4 条**

在 `.config/fish/conf.d` 之后、`.xonshrc` 之前插入（`path.join` 构造，与列表同形）：

```ts
    path.join(home, '.config', 'fish', 'functions'),
    path.join(home, '.config', 'fish', 'completions'),
    path.join(home, '.curlrc'),
    path.join(home, '.inputrc'),
```

并把函数上方注释补一句：`2026-12-26 扩充 fish functions / completions 与 ~/.curlrc、~/.inputrc（22 条）`。

- [ ] **Step 4: 运行测试，确认通过**

Run: `cd electron && node scripts/test.mjs tests/sandbox/policy.test.ts`
Expected: PASS（该文件全绿；含祖先推导仍为 4 条、同步锁两侧同答案）。

- [ ] **Step 5: 提交**

```bash
cd /Users/stbearangel/dev/AiProject/moo-studio
git add electron/src/main/sandbox/policy.ts electron/tests/sandbox/policy.test.ts
git commit -m "feat: 沙箱自启动保护清单扩充 fish 函数补全与 curlrc inputrc"
```

---

### Task 2: 行为锁（真实 seatbelt、文件写工具、bash 提示）

**Files:**
- Modify: `electron/tests/sandbox/seatbelt-behavior.darwin.test.ts:459-482`（零误伤对照）、在 `自启动位置：硬链接 / 符号链接落位同样被拒` 之后新增用例
- Modify: `electron/tests/files/workspace-fs.test.ts`（`WorkspaceFS 写模式 × 自启动位置` describe 内追加）
- Modify: `electron/tests/agent/tools/sandbox-write-hint.test.ts`（`splitProtectedPaths / decideWriteBlock` describe 内追加 / 扩展）

**Interfaces:**
- Consumes: Task 1 的 `autostartProtectedPaths(home)`（22 条）、`buildPolicy`、`renderSeatbeltProfile`、`WorkspaceFS`、`splitProtectedPaths` / `decideWriteBlock`（均现有签名，不改）。
- Produces: 无新增导出。

- [ ] **Step 1: 更新 `seatbelt-behavior.darwin.test.ts` 的零误伤对照**

把 `mkdir "$HOME/.config/fish/functions"` 改成非受保护子目录，并加上「仍应可写」的非目标文件：

```ts
        + 'mkdir "$HOME/.config/momo-newdir" && mkdir "$HOME/.config/fish/momo-newdir" && '
        + 'touch "$HOME/.gitconfig" && mkdir -p "$HOME/.docker" && touch "$HOME/.docker/config.json" && '
```

期望 rel 数组同步改为：

```ts
      for (const rel of ['momo-newfile', 'momo-newdir', path.join('Library', 'momo-newfile'), path.join('.config', 'momo-newdir'), path.join('.config', 'fish', 'momo-newdir'), '.gitconfig', path.join('.docker', 'config.json')]) {
```

`finally` 补清理 `fs.rmSync(path.join(home, '.gitconfig'), { force: true });` 与 `fs.rmSync(path.join(home, '.docker'), { recursive: true, force: true });`。

- [ ] **Step 2: 新增 full-disk 真实内核拒写用例**

在 `seatbelt-behavior.darwin.test.ts` 自启动段新增：

```ts
  it('自启动清单扩充：fish functions / completions、.curlrc、.inputrc 写入被拒（full-disk）', () => {
    seedRealFish();
    try {
      const r = runSandboxed(
        'full-disk',
        false,
        'touch "$HOME/.curlrc"; touch "$HOME/.inputrc"; mkdir "$HOME/.config/fish/functions"; mkdir "$HOME/.config/fish/completions"',
      );
      expect(r.stderr.match(/Operation not permitted/g)).toHaveLength(4);
      for (const rel of ['.curlrc', '.inputrc', path.join('.config', 'fish', 'functions'), path.join('.config', 'fish', 'completions')]) {
        expect(fs.existsSync(path.join(home, rel)), rel).toBe(false);
      }
    } finally {
      fs.rmSync(path.join(home, '.curlrc'), { force: true });
      fs.rmSync(path.join(home, '.inputrc'), { force: true });
      cleanupConfig();
    }
  });
```

- [ ] **Step 3: 在 `workspace-fs.test.ts` 追加文件写侧回归锁**

在 `describe('WorkspaceFS 写模式 × 自启动位置…')` 内追加（先清理可能有残留的 fish 受保护目录）：

```ts
  it('新增自启动条目：extra 根 = HOME 时 ~/.curlrc、~/.inputrc、fish functions/completions 拒绝；fish 其它子目录照常', async () => {
    extraWs.setExtraRootDirs([home]);
    const fish = path.join(home, '.config', 'fish');
    fs.mkdirSync(fish, { recursive: true });
    fs.rmSync(path.join(fish, 'functions'), { recursive: true, force: true });
    fs.rmSync(path.join(fish, 'completions'), { recursive: true, force: true });
    for (const rel of [['.curlrc'], ['.inputrc']]) {
      await expect(extraWs.writeFile(path.join(home, ...rel), 'evil')).rejects.toThrow(/^自启动位置禁止写入: /);
    }
    for (const name of ['functions', 'completions']) {
      await expect(extraWs.createDir(path.join(fish, name))).rejects.toThrow(/^自启动位置禁止写入: /);
    }
    const okDir = path.join(fish, 'momo-ok');
    await extraWs.createDir(okDir);
    await extraWs.writeFile(path.join(okDir, 'ok.txt'), 'ok');
    expect(fs.readFileSync(path.join(okDir, 'ok.txt'), 'utf-8')).toBe('ok');
    for (const rel of ['.curlrc', '.inputrc']) expect(fs.existsSync(path.join(home, rel)), rel).toBe(false);
    for (const name of ['functions', 'completions']) expect(fs.existsSync(path.join(fish, name)), name).toBe(false);
    fs.rmSync(okDir, { recursive: true, force: true });
    fs.rmSync(path.join(home, '.curlrc'), { force: true });
    fs.rmSync(path.join(home, '.inputrc'), { force: true });
  });
```

- [ ] **Step 4: 在 `sandbox-write-hint.test.ts` 追加提示侧锁**

在 `describe('splitProtectedPaths / decideWriteBlock…')` 内追加：

```ts
  it('新增自启动条目：splitProtectedPaths 命中、邻居不命中、decideWriteBlock 判 protectedOnly', () => {
    const home = '/h';
    for (const rel of ['.curlrc', '.inputrc', '.config/fish/functions', '.config/fish/completions', '.config/fish/functions/evil.fish', '.config/fish/completions/evil.fish']) {
      const p = `${home}/${rel}`;
      expect(splitProtectedPaths([p], autostartProtectedPaths(home)), p).toEqual({ others: [], protectedHit: true });
    }
    for (const rel of ['.curlrc.bak', '.inputrc.bak', '.config/fish/momo-newdir']) {
      const p = `${home}/${rel}`;
      expect(splitProtectedPaths([p], autostartProtectedPaths(home)), p).toEqual({ others: [p], protectedHit: false });
    }
    for (const [rel, cmd] of [['.curlrc', 'echo x >> ~/.curlrc'], ['.config/fish/functions/evil.fish', 'echo x > ~/.config/fish/functions/evil.fish']]) {
      const err = `/bin/bash: /h/${rel}: Operation not permitted`;
      expect(decideWriteBlock('seatbelt/net-on', cmd, err, '', '/ws', '/h')).toEqual({ blocked: false, dirs: [], protectedOnly: true });
    }
  });
```

- [ ] **Step 5: 运行定向测试**

Run（逐个文件；`seatbelt-behavior.darwin.test.ts` 允许既有环境失败那一条，其余须全过）：

```bash
export PATH=/Users/stbearangel/.nvm/versions/node/v24.14.1/bin:$PATH
cd /Users/stbearangel/dev/AiProject/moo-studio/electron
node scripts/test.mjs tests/sandbox/seatbelt-behavior.darwin.test.ts
node scripts/test.mjs tests/sandbox/macos.test.ts
node scripts/test.mjs tests/files/workspace-fs.test.ts
node scripts/test.mjs tests/agent/tools/sandbox-write-hint.test.ts
```

Expected: 新增 / 修改用例全部 PASS；`seatbelt-behavior` 若仍出现 `允许：同一探针应用被拉起` 失败，记录为已知环境失败（不改它），其余通过；`macos.test.ts` 全绿。

- [ ] **Step 6: 提交**

```bash
cd /Users/stbearangel/dev/AiProject/moo-studio
git add electron/tests/sandbox/seatbelt-behavior.darwin.test.ts electron/tests/files/workspace-fs.test.ts electron/tests/agent/tools/sandbox-write-hint.test.ts
git commit -m "test: 自启动清单扩充的真实内核与文件写侧回归锁"
```

---

### Task 3: 文档、消费面矩阵与门禁

**Files:**
- Modify: `docs/specs/2026-12-19-sandbox-default-allow-core-deny-design.md`（§5.3 表格 + 附录 B 的 B13）
- Modify: `docs/specs/2026-12-26-sandbox-autostart-list-expand-design.md`（状态；可补实施后确认）
- Modify: `AGENTS.md`（18 条 → 22 条的两处表述 + 新特性条目 + 关键文档）
- Modify: `CHANGELOG.md`（顶部新增 `## [未发布] — 沙箱自启动保护清单扩充…` 小节）
- Create/Modify: `.omo/feature-matrices/2026-12-26-sandbox-autostart-list-expand.md`（gitignored；W1–W4 已落、W5 回填测试证据）

**Interfaces:**
- Consumes: Task 1 / Task 2 已通过的测试名与结果。
- Produces: 文档与矩阵；无代码接口。

- [ ] **Step 1: 更新设计稿与 B13**

`2026-12-19` 设计稿 §5.3 表格新增两行：
- `~/.config/fish/functions`、`~/.config/fish/completions` | fish 函数与补全目录（启动自动加载 / 补全时执行；2026-12-26 扩充）
- `~/.curlrc`、`~/.inputrc` | curl 与 readline 配置（沙箱外后续命令读取；2026-12-26 扩充）

B13 的「自启动清单没有盖住的位置（待负责人定）」改写为「2026-12-26 负责人已定」：fish functions/completions 与 `~/.curlrc` / `~/.inputrc` 已补（22 条）；`~/.gitconfig`、`~/.docker/config.json` 有意不补（agent 常改全局 git 配置；研发常操作 Docker）；工作空间 `.git/hooks` 另行立项；PATH 目录不补；Linux 项仍待 Linux 对齐。指向新设计稿 `docs/specs/2026-12-26-sandbox-autostart-list-expand-design.md`。

`2026-12-26` 设计稿状态改为「已批准并实施（2026-12-26）」；可在文末补一行验证结果（测试文件与用例）。

- [ ] **Step 2: 更新 AGENTS.md 与 CHANGELOG.md**

- `AGENTS.md`：两处 `18 条` 改为 `22 条（2026-12-26 扩充：fish functions / completions、.curlrc、.inputrc）`；顶部特性清单加一条「**沙箱自启动保护清单扩充（2026-12-26）**」摘要（22 条、决定：不补 .gitconfig/.docker config/PATH、.git/hooks 另行立项、Linux 待对齐）；关键文档区加新设计稿与计划路径。
- `CHANGELOG.md`：顶部加 `## [未发布] — 沙箱自启动保护清单扩充（fish 函数 / 补全、curlrc、inputrc；2026-12-26）`，含依据、改动、防线（测试名）、验证（定向门禁 + typecheck/lint）、已知限制 / 待负责人（Linux 未覆盖；.git/hooks 另行立项；gitconfig/docker config 有意不补）。

- [ ] **Step 3: 写消费面矩阵并回填 W5**

`.omo/feature-matrices/2026-12-26-sandbox-autostart-list-expand.md`：W1 锚①列出 `autostartProtectedPaths` / `autostartProtectedAncestorDirs` / `isProtectedWritePath` / `splitProtectedPaths` / `buildPolicy` / `renderSeatbeltProfile` / `WorkspaceFS` 行；四类展示面（资源目录页、选择器候选、命令引用入口、编辑器）全部「不改（本条无 UI 呈现）」；新建 / 存量 / builtin 列如实填；W3「反查差集为空」；W4 八项是非题全填；W5 每格填测试名 / 结果。

- [ ] **Step 4: 运行门禁**

```bash
export PATH=/Users/stbearangel/.nvm/versions/node/v24.14.1/bin:$PATH
cd /Users/stbearangel/dev/AiProject/moo-studio
npx pnpm@9.0.0 typecheck
npx pnpm@9.0.0 lint
cd electron
node scripts/test.mjs tests/sandbox/policy.test.ts
node scripts/test.mjs tests/sandbox/seatbelt-behavior.darwin.test.ts
node scripts/test.mjs tests/sandbox/macos.test.ts
node scripts/test.mjs tests/files/workspace-fs.test.ts
node scripts/test.mjs tests/agent/tools/sandbox-write-hint.test.ts
```

Expected: typecheck / lint 退 0；`policy` / `macos` / `workspace-fs` / `sandbox-write-hint` 全绿；`seatbelt-behavior` 新增用例全绿、既有环境失败（若有）如实记录。真实库只读核对工作空间数不变（可用 `sqlite3 'file:'"$HOME"'/.momo-studio/state.db?immutable=1' "SELECT count(*) FROM workspaces"`，只读）。

- [ ] **Step 5: 提交文档**

```bash
cd /Users/stbearangel/dev/AiProject/moo-studio
git add docs/specs/2026-12-19-sandbox-default-allow-core-deny-design.md docs/specs/2026-12-26-sandbox-autostart-list-expand-design.md docs/plans/2026-12-26-sandbox-autostart-list-expand.md AGENTS.md CHANGELOG.md
git commit -m "docs: 沙箱自启动保护清单扩充——设计、计划与研发账本回填"
```

（`.omo/` 与 `.superpowers/` 按仓库惯例 gitignored，不进提交。）
