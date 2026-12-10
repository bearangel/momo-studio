# db-pro 脚本文件执行通道实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让 db-pro 的 `script_execute` 支持「当前工作空间内的脚本文件路径」，几 MB 的脚本不再经过 agent 上下文，审批与执行之间用 sha256 锁保证字节一致。

**Architecture:** 工具层用宿主的 `wsFs.assertInWorkspace` 解析并校验路径，只把绝对路径交给插件 service；service 读文件、分析、把路径 + sha256 + 大小写进审批 payload（不写全文）；批准后重读并校验哈希，文件变化则拒绝执行。宿主运行时零改动。

**Tech Stack:** Node 24、纯 JS（`node:fs` / `node:crypto`）、Vitest；`momo-plugin` 的 db-pro 插件；宿主仅一条 renderer 回归测试。

**Spec:** `docs/specs/2026-12-10-db-pro-script-file-execution-design.md`

## Global Constraints

- Node 24（`nvm use 24`）；`momo-plugin` 测试命令：`cd /Users/stbearangel/dev/AiProject/momo-plugin && npx vitest run tests/db-pro/<file>`。
- 代码注释、文档、提交说明用中文；标识符英文。
- 不新增依赖，不改 `electron/` 或 `renderer/` 的运行时行为。
- 内联 `script` 通道（非 dryrun）逐字不变：2MB 上限、payload 全文、执行路径、返回字段形状；dryrun 的语句投影去掉 `text` 是有意变更（设计 D7），对 inline 与 path 同时生效。
- 路径通道：仅当前工作空间内；文件上限 32MB；语句数上限仍 10000。
- 审批 payload 不得出现脚本全文；执行前必须校验 sha256 与大小。
- `momo-plugin` 从 `main` 切出分支 `feat/db-pro-script-file`；版本 `0.3.0` → `0.4.0`。

## Review Focus

1. `script_path` 指向工作空间外（`../`、绝对路径、symlink 逃逸）→ 工具层 `wsFs` 必须拒绝，且不读文件、不建审批卡。
2. 批准与执行之间文件被修改 / 删除 / 替换 → 必须 `file_changed` 且不执行，不得回退到提交时内容或历史结果。
3. 内联脚本（存量，非 dryrun）→ 提交返回、审批 payload、`script_status` 行为逐字不变，不新增字段；dryrun 语句投影去掉 `text` 是设计 D7 的有意例外。
4. 大脚本 dryrun → 语句与预检各最多 200 条，输出有界，不得因一万条语句撑爆上下文。
5. 宿主审批卡遇到 path payload（没有 `db.script`）→ 仍渲染连接、SQL 元数据与头部预览，不报错。

---

### Task 1: service 路径提交（读取 / 校验 / hash / 审批 payload）

**Files:**
- Modify: `momo-plugin/plugins/db-pro/service/script-state.js`
- Test: `momo-plugin/tests/db-pro/script-state.test.mjs`

**Interfaces:**
- Consumes: 现有 `createScriptState({ humanGate, analyze, precheck, run, dataDir, log, permissionsOf })`。
- Produces: 新导出 `MAX_SCRIPT_FILE_BYTES = 32 * 1024 * 1024`；`submit(p)` 接受 `p.scriptPath`（绝对路径）+ `p.workspaceDir`；path 模式返回追加 `scriptFilePath`；审批 payload 的 `db` 带 `scriptPath` / `workspaceDir` / `scriptFilePath` / `scriptHash` / `scriptSize`，不带 `script`。

- [ ] **Step 1: 写失败测试（提交与拒绝面）**

在 `tests/db-pro/script-state.test.mjs` 顶部补 `createHash` 导入与辅助函数，然后新增 describe：

```js
import { createHash } from 'node:crypto';

function makeWorkspace() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dbpro-ws-'));
}
function writeScript(dir, rel, content) {
  const file = path.join(dir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

describe('script-state · 路径脚本提交', () => {
  const CONTENT = "SET @__script_no = 'S1';\nSELECT 1;\n";
  const expectedHash = () => createHash('sha256').update(Buffer.from(CONTENT, 'utf-8')).digest('hex');

  it('payload 只存路径 / 哈希 / 大小，正文不进审批载荷', async () => {
    const { state, gate } = makeDeps();
    const ws = makeWorkspace();
    const file = writeScript(ws, 'scripts/a.sql', CONTENT);
    const r = await state.submit({ connection: 'c', scriptPath: file, workspaceDir: ws, sessionId: 's' });
    const card = gate.created[0];
    const db = JSON.parse(card.payloadJson).db;
    expect(db.script).toBeUndefined();
    expect(db.scriptPath).toBe(fs.realpathSync(file));
    expect(db.workspaceDir).toBe(fs.realpathSync(ws));
    expect(db.scriptFilePath).toBe('scripts/a.sql');
    expect(db.scriptHash).toBe(expectedHash());
    expect(db.scriptSize).toBe(Buffer.byteLength(CONTENT, 'utf-8'));
    expect(db.sql).toContain('-- 脚本文件：scripts/a.sql');
    expect(db.sql).toContain('SELECT 1;');
    expect(card.title).toContain('a.sql');
    expect(card.prompt).toContain('脚本文件：scripts/a.sql');
    expect(r.scriptFilePath).toBe('scripts/a.sql');
  });

  it('dryrun 走路径 → 返回 scriptFilePath，不建审批卡', async () => {
    const { state, gate } = makeDeps();
    const ws = makeWorkspace();
    const file = writeScript(ws, 'scripts/a.sql', CONTENT);
    const r = await state.submit({ connection: 'c', scriptPath: file, workspaceDir: ws, sessionId: 's', dryrun: true });
    expect(r.dryrun).toBe(true);
    expect(r.scriptFilePath).toBe('scripts/a.sql');
    expect(r.statements[0].text).toBeUndefined();
    expect(gate.created).toHaveLength(0);
  });

  it('script 与 scriptPath 必须二选一', async () => {
    const { state } = makeDeps();
    const ws = makeWorkspace();
    const file = writeScript(ws, 'scripts/a.sql', CONTENT);
    await expect(state.submit({ connection: 'c', script: 'X', scriptPath: file, workspaceDir: ws, sessionId: 's' }))
      .rejects.toThrow(/二选一/);
    await expect(state.submit({ connection: 'c', sessionId: 's' })).rejects.toThrow(/二选一/);
  });

  it('越界 / 相对路径 / 不存在 / 目录 / 超 32MB 全部拒绝', async () => {
    const { state } = makeDeps();
    const ws = makeWorkspace();
    const file = writeScript(ws, 'scripts/a.sql', CONTENT);
    const outside = makeWorkspace();
    const outsideFile = writeScript(outside, 'x.sql', 'SELECT 1;');
    const base = { connection: 'c', workspaceDir: ws, sessionId: 's' };

    await expect(state.submit({ ...base, scriptPath: outsideFile })).rejects.toThrow(/越界/);
    await expect(state.submit({ ...base, scriptPath: 'scripts/a.sql' })).rejects.toThrow(/绝对路径/);
    await expect(state.submit({ ...base, scriptPath: path.join(ws, 'nope.sql') })).rejects.toThrow(/不存在或不可读/);
    fs.mkdirSync(path.join(ws, 'sub'));
    await expect(state.submit({ ...base, scriptPath: path.join(ws, 'sub') })).rejects.toThrow(/不是文件/);

    const big = path.join(ws, 'big.sql');
    fs.writeFileSync(big, 'x');
    fs.truncateSync(big, MAX_SCRIPT_FILE_BYTES + 1);
    await expect(state.submit({ ...base, scriptPath: big })).rejects.toThrow(/32MB/);
  });
});
```

同时把文件顶部的解构改为：

```js
const { createScriptState, MAX_SCRIPT_FILE_BYTES } = m;
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd /Users/stbearangel/dev/AiProject/momo-plugin && npx vitest run tests/db-pro/script-state.test.mjs`
Expected: 新用例失败（`MAX_SCRIPT_FILE_BYTES` 为 undefined / `scriptPath` 未处理）。

- [ ] **Step 3: 实现路径读取与 payload**

在 `service/script-state.js`：

1. 顶部加 `const { createHash } = require('node:crypto');`。
2. 常量与导出：

```js
const MAX_SCRIPT_FILE_BYTES = 32 * 1024 * 1024;
```

```js
module.exports = { createScriptState, MAX_SCRIPT_BYTES, MAX_STATEMENTS, MAX_SCRIPT_FILE_BYTES };
```

3. 模块级辅助函数（放在 `readEntries` 之后）：

```js
function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function formatSize(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

/** 读取并校验工作空间内脚本文件；返回正文、规范路径、相对路径、大小与 sha256。 */
function readScriptFile({ scriptPath, workspaceDir }) {
  if (typeof workspaceDir !== 'string' || workspaceDir === '') {
    throw new Error('script_path 模式缺少 workspaceDir（工具层应注入当前工作空间）');
  }
  if (!path.isAbsolute(workspaceDir)) {
    throw new Error('workspaceDir 必须是绝对路径');
  }
  if (typeof scriptPath !== 'string' || scriptPath === '') {
    throw new Error('script_path 不能为空');
  }
  if (!path.isAbsolute(scriptPath)) {
    throw new Error('script_path 必须是绝对路径（工具层应先用工作空间沙箱解析）');
  }
  let wsReal;
  try {
    wsReal = fs.realpathSync(workspaceDir);
  } catch {
    throw new Error(`工作空间目录不存在：${workspaceDir}`);
  }
  let fileReal;
  try {
    fileReal = fs.realpathSync(scriptPath);
  } catch {
    throw new Error(`脚本文件不存在或不可读：${scriptPath}`);
  }
  const rel = path.relative(wsReal, fileReal);
  if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`script_path 越界：${scriptPath} 不在当前工作空间内`);
  }
  let stat;
  try {
    stat = fs.statSync(fileReal);
  } catch {
    throw new Error(`脚本文件不存在或不可读：${scriptPath}`);
  }
  if (!stat.isFile()) throw new Error(`script_path 不是文件：${scriptPath}`);
  if (stat.size > MAX_SCRIPT_FILE_BYTES) {
    throw new Error('脚本文件超过 32MB 上限——请拆分后分批执行');
  }
  const buf = fs.readFileSync(fileReal);
  if (buf.length > MAX_SCRIPT_FILE_BYTES) {
    throw new Error('脚本文件超过 32MB 上限——请拆分后分批执行');
  }
  return {
    script: buf.toString('utf-8'),
    fileReal,
    relPath: rel.split(path.sep).join('/'),
    size: buf.length,
    hash: sha256(buf),
  };
}
```

4. 在 `submit` 开头替换脚本文本解析：

```js
const hasInline = typeof p.script === 'string';
const hasPath = typeof p.scriptPath === 'string' && p.scriptPath !== '';
if (hasInline && hasPath) {
  throw new Error('script 与 script_path 必须二选一：传正文用 script，传工作空间内脚本文件用 script_path');
}
if (!hasInline && !hasPath) {
  throw new Error('script 与 script_path 必须二选一：传正文用 script，传工作空间内脚本文件用 script_path');
}
let script = '';
let file = null;
if (hasPath) {
  file = readScriptFile({ scriptPath: p.scriptPath, workspaceDir: p.workspaceDir });
  script = file.script;
} else {
  script = p.script;
  if (Buffer.byteLength(script, 'utf-8') > MAX_SCRIPT_BYTES) {
    throw new Error('脚本超过 2MB 上限——请拆分后分批执行');
  }
}
```

5. 构造正文头部、`sql` 与审批用的 `bodyHead`（放在 `const head = ...` 原位置）：

```js
const bodyLines = script.split('\n');
const bodyHead = bodyLines.slice(0, 20).join('\n');
const sql = file
  ? [
      `-- 脚本文件：${file.relPath}（${formatSize(file.size)} · sha256 ${file.hash.slice(0, 12)}）`,
      `-- 语句：${analysis.statements.length} · ${countText || '（无）'}`,
      ...bodyLines.slice(0, 18),
    ].join('\n')
  : bodyHead;
```

6. 审批 `title`：path 模式用文件名：

```js
const base = path.basename(file ? file.relPath : '');
title: file
  ? `脚本执行：${base} · ${connection} · ${analysis.statements.length} 语句`
  : `脚本执行：${analysis.scriptNo ?? '未识别'} · ${connection} · ${analysis.statements.length} 语句`,
```

7. `prompt` 在 path 模式加一行（放在分类行之前）；原有的 `脚本头部预览：\n${head}` 改为 `脚本头部预览：\n${bodyHead}`：

```js
...(file ? [`脚本文件：${file.relPath}（${formatSize(file.size)} · sha256 ${file.hash.slice(0, 12)}）`] : []),
```

8. payload 的 `db` 改为：

```js
db: file
  ? {
      kind: 'script', connection, sql, opClass: 'script',
      scriptPath: file.fileReal, workspaceDir: fs.realpathSync(p.workspaceDir),
      scriptFilePath: file.relPath, scriptHash: file.hash, scriptSize: file.size,
      onError, summary: analysis.summary, scriptNo: analysis.scriptNo,
    }
  : { kind: 'script', connection, sql: bodyHead, opClass: 'script', script, onError, summary: analysis.summary, scriptNo: analysis.scriptNo },
```

注意：inline 分支的 `sql` 保持原来的正文头部（`bodyHead`，不要带元数据注释）。

9. 提交返回与空脚本返回追加 `scriptFilePath`：

```js
return {
  requestId: id, status: 'pending', summary: analysis.summary, scriptNo: analysis.scriptNo,
  ...(file ? { scriptFilePath: file.relPath } : {}),
};
```

空脚本分支同理；dryrun 分支同理（语句投影去掉 `text`）：

```js
return {
  dryrun: true,
  statements: (analysis.statements ?? []).map(({ idx, line, keyword, cls, tables }) => ({ idx, line, keyword, cls, tables })),
  warnings: analysis.warnings,
  summary: analysis.summary, scriptNo: analysis.scriptNo, precheck: pc,
  ...(file ? { scriptFilePath: file.relPath } : {}),
};
```

- [ ] **Step 4: 跑测试确认通过**

Run: `cd /Users/stbearangel/dev/AiProject/momo-plugin && npx vitest run tests/db-pro/script-state.test.mjs`
Expected: 全部 PASS（含既有内联用例）。

- [ ] **Step 5: 提交**

```bash
cd /Users/stbearangel/dev/AiProject/momo-plugin
git add plugins/db-pro/service/script-state.js tests/db-pro/script-state.test.mjs
git commit -m "feat(db-pro): 支持按工作空间路径提交脚本（payload 只存路径与哈希）"
```

---

### Task 2: 执行期 hash 锁与 `file_changed`

**Files:**
- Modify: `momo-plugin/plugins/db-pro/service/script-state.js`
- Test: `momo-plugin/tests/db-pro/script-state.test.mjs`

**Interfaces:**
- Consumes: Task 1 的 `readScriptFile` 与 payload 字段。
- Produces: `status({ requestId })` 新增 `{ status: 'file_changed', note: string }`；历史条目 `status: 'stale'`；`history()` 条目带 `scriptFilePath`。

- [ ] **Step 1: 写失败测试（执行与 stale）**

追加 describe：

```js
describe('script-state · 路径脚本执行 hash 锁', () => {
  const CONTENT = 'SELECT 1;\n';

  async function approveAndPoll(state, rows, requestId) {
    rows.get(requestId).status = 'answered';
    rows.get(requestId).answerJson = JSON.stringify({ decision: 'approve' });
    let last = await state.status({ requestId });
    for (let i = 0; i < 50 && last.status === 'running'; i += 1) {
      await new Promise((res) => setTimeout(res, 5));
      last = await state.status({ requestId });
    }
    return last;
  }

  it('文件未变 → run 收到正文；历史带 scriptFilePath', async () => {
    let ran = null;
    const { state, rows } = makeDeps({ run: async (payload) => {
      ran = payload;
      return { ok: true, total: 2, executed: 2, results: [], durationMs: 1 };
    } });
    const ws = makeWorkspace();
    const file = writeScript(ws, 'scripts/a.sql', CONTENT);
    const { requestId } = await state.submit({ connection: 'c', scriptPath: file, workspaceDir: ws, sessionId: 's' });
    const last = await approveAndPoll(state, rows, requestId);
    expect(last.status).toBe('executed');
    expect(ran.script).toBe(CONTENT);
    expect(ran.scriptPath).toBe(fs.realpathSync(file));
    const hist = await state.history({ limit: 10 });
    expect(hist.entries[0].scriptFilePath).toBe('scripts/a.sql');
  });

  it('批准后文件被改 → file_changed，run 不调用，stale 只落一次', async () => {
    let runs = 0;
    const { state, rows } = makeDeps({ run: async () => {
      runs += 1;
      return { ok: true, total: 1, executed: 1, results: [], durationMs: 1 };
    } });
    const ws = makeWorkspace();
    const file = writeScript(ws, 'scripts/a.sql', CONTENT);
    const { requestId } = await state.submit({ connection: 'c', scriptPath: file, workspaceDir: ws, sessionId: 's' });
    fs.writeFileSync(file, 'SELECT 2;\n');
    const first = await approveAndPoll(state, rows, requestId);
    expect(first.status).toBe('file_changed');
    expect(first.note).toMatch(/已变化/);
    expect((await state.status({ requestId })).status).toBe('file_changed');
    expect(runs).toBe(0);
    const stale = (await state.history({ limit: 10 })).entries.filter((e) => e.result === 'stale');
    expect(stale).toHaveLength(1);
    expect(stale[0].scriptFilePath).toBe('scripts/a.sql');
  });

  it('批准后文件被删 → file_changed，run 不调用', async () => {
    let runs = 0;
    const { state, rows } = makeDeps({ run: async () => { runs += 1; return { ok: true, total: 1, executed: 1, results: [], durationMs: 1 }; } });
    const ws = makeWorkspace();
    const file = writeScript(ws, 'scripts/a.sql', CONTENT);
    const { requestId } = await state.submit({ connection: 'c', scriptPath: file, workspaceDir: ws, sessionId: 's' });
    fs.unlinkSync(file);
    const last = await approveAndPoll(state, rows, requestId);
    expect(last.status).toBe('file_changed');
    expect(runs).toBe(0);
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd /Users/stbearangel/dev/AiProject/momo-plugin && npx vitest run tests/db-pro/script-state.test.mjs`
Expected: 新用例失败（`status` 仍按 `payload.script` 解析 / 返回 executed 或 invalid_payload）。

- [ ] **Step 3: 实现执行期校验与 stale 状态**

在 `script-state.js`：

1. 在 `status` 的 `const prior = records.get(requestId);` 之后、`attempting` 判定之前加：

```js
if (prior?.status === 'stale') {
  return { status: 'file_changed', note: prior.errorSummary ?? '脚本文件在批准后已变化——本次未执行' };
}
```

2. 把 `let job = jobs.get(requestId); if (!job) { ... }` 内的 payload 解析替换为：

```js
let payload = null;
try { payload = row.payloadJson ? JSON.parse(row.payloadJson).db : null; } catch { payload = null; }
if (!payload || payload.kind !== 'script' || typeof payload.connection !== 'string') {
  return { status: 'invalid_payload' };
}
const hasPath = typeof payload.scriptPath === 'string' && payload.scriptPath !== '';
if (!hasPath && typeof payload.script !== 'string') return { status: 'invalid_payload' };

let script = payload.script;
if (hasPath) {
  if (typeof payload.workspaceDir !== 'string' || payload.workspaceDir === ''
    || typeof payload.scriptHash !== 'string' || typeof payload.scriptSize !== 'number') {
    return { status: 'invalid_payload' };
  }
  let read;
  try {
    read = readScriptFile({ scriptPath: payload.scriptPath, workspaceDir: payload.workspaceDir });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    append({
      requestId, status: 'stale', at: Date.now(), connection: payload.connection,
      scriptNo: payload.scriptNo ?? null, scriptFilePath: payload.scriptFilePath ?? null,
      errorSummary: message,
    });
    return { status: 'file_changed', note: message };
  }
  if (read.size !== payload.scriptSize || read.hash !== payload.scriptHash) {
    const message = '脚本文件在批准后已变化（sha256 不一致），本次未执行——请核对文件后重新发起';
    append({
      requestId, status: 'stale', at: Date.now(), connection: payload.connection,
      scriptNo: payload.scriptNo ?? null, scriptFilePath: payload.scriptFilePath ?? read.relPath,
      errorSummary: message,
    });
    return { status: 'file_changed', note: message };
  }
  script = read.script;
}
```

3. 把 `run(payload)` 改为：

```js
.then(() => run(hasPath ? { ...payload, script } : payload))
```

4. 执行成功 / 失败的 `append` 增加 `scriptFilePath`：

```js
...(hasPath ? { scriptFilePath: payload.scriptFilePath ?? null } : {}),
```

（两处 append 都要加；inline 不新增字段。）

5. `history()` 的 `map` 增加：

```js
scriptFilePath: e.scriptFilePath ?? null,
```

- [ ] **Step 4: 跑测试确认通过**

Run: `cd /Users/stbearangel/dev/AiProject/momo-plugin && npx vitest run tests/db-pro/script-state.test.mjs`
Expected: 全部 PASS。

- [ ] **Step 5: 提交**

```bash
cd /Users/stbearangel/dev/AiProject/momo-plugin
git add plugins/db-pro/service/script-state.js tests/db-pro/script-state.test.mjs
git commit -m "feat(db-pro): 脚本文件执行前校验 sha256，变化则拒绝执行"
```

---

### Task 3: 工具面（`script_path` / 渲染 / dryrun 截断）

**Files:**
- Modify: `momo-plugin/plugins/db-pro/tools/index.js`
- Test: `momo-plugin/tests/db-pro/tools.test.mjs`

**Interfaces:**
- Consumes: Task 1 的 `scriptFilePath` 返回字段；Task 2 的 `file_changed` 状态。
- Produces: `script_execute` 的 `script_path` 入参；service 入参 `scriptPath` + `workspaceDir`；dryrun 渲染上限常量 `DRYRUN_MAX_ITEMS = 200`。

- [ ] **Step 1: 写失败测试**

在 `tests/db-pro/tools.test.mjs` 追加：

```js
describe('script_path 工具面', () => {
  function mkPathTools() {
    const calls = [];
    const callService = vi.fn(async (method, params) => {
      calls.push({ method, params });
      if (method === 'scriptExecute') {
        return { requestId: 'r1', status: 'pending', scriptNo: 'S1', summary: { statementCount: 2 }, scriptFilePath: 'scripts/a.sql' };
      }
      if (method === 'scriptStatus') {
        return { status: 'file_changed', note: '脚本文件在批准后已变化（sha256 不一致）' };
      }
      return { entries: [] };
    });
    const wsFs = { assertInWorkspace: vi.fn((p) => `/ws/${p}`) };
    return {
      tools: createTools({ callService }),
      callService,
      wsFs,
      toolCtx: { roomId: 'room1', taskId: 't1', workspaceDir: '/ws', wsFs },
    };
  }

  it('定义：script_path 存在，required 仅 connection', () => {
    const defs = createTools({ callService: async () => ({}) }).getDefs();
    const d = defs.find((x) => x.name === 'script_execute');
    expect(d.inputSchema.required).toEqual(['connection']);
    expect(d.inputSchema.properties.script_path).toBeDefined();
    expect(d.description).toContain('script_path');
  });

  it('script_path → scriptPath + workspaceDir，删除原键且不传正文', async () => {
    const { tools, callService, wsFs, toolCtx } = mkPathTools();
    const text = await tools.execute('script_execute', { connection: 'c', script_path: 'scripts/a.sql' }, toolCtx);
    expect(wsFs.assertInWorkspace).toHaveBeenCalledWith('scripts/a.sql');
    const params = callService.mock.calls[0][1];
    expect(params).toMatchObject({
      connection: 'c',
      scriptPath: '/ws/scripts/a.sql',
      workspaceDir: '/ws',
      sessionId: 'room1',
      taskId: 't1',
    });
    expect(params).not.toHaveProperty('script_path');
    expect(params).not.toHaveProperty('script');
    expect(text).toContain('scripts/a.sql');
  });

  it('越界 → wsFs 抛错，service 不被调用', async () => {
    const { tools, callService, wsFs, toolCtx } = mkPathTools();
    wsFs.assertInWorkspace.mockImplementation(() => { throw new Error('路径越界: ../x'); });
    await expect(tools.execute('script_execute', { connection: 'c', script_path: '../x' }, toolCtx))
      .rejects.toThrow(/越界/);
    expect(callService).not.toHaveBeenCalled();
  });

  it('dryrun 截断语句与预检到 200 条', async () => {
    const statements = Array.from({ length: 250 }, (_, i) => ({
      idx: i + 1, line: i + 1, cls: 'read', keyword: `kw${i + 1}`, tables: [],
    }));
    const items = Array.from({ length: 250 }, (_, i) => ({ level: 'info', message: `item-${i + 1}` }));
    const callService = vi.fn(async (method) => method === 'scriptExecute'
      ? { dryrun: true, statements, summary: { statementCount: 250, counts: {}, tables: [] }, precheck: { ran: true, supported: true, items } }
      : {});
    const tools = createTools({ callService });
    const out = await tools.execute('script_execute', { connection: 'c', script: 'X', dryrun: true }, { roomId: 'r' });
    expect(out).toContain('仅列出前 200 条');
    expect(out).toContain('kw200');
    expect(out).not.toContain('kw201');
    expect(out).toContain('item-200');
    expect(out).not.toContain('item-201');
  });

  it('script_status file_changed → 未执行文案', async () => {
    const { tools } = mkPathTools();
    const text = await tools.execute('script_status', { requestId: 'r1' }, { roomId: 'room1' });
    expect(text).toContain('脚本未执行');
    expect(text).toContain('sha256 不一致');
  });

  it('script_history 带 scriptFilePath 时显示', async () => {
    const callService = vi.fn(async (method) => method === 'scriptHistory'
      ? { entries: [{ at: Date.now(), connection: 'c', scriptFilePath: 'scripts/a.sql', scriptNo: null, result: 'ok' }] }
      : {});
    const tools = createTools({ callService });
    const text = await tools.execute('script_history', {}, { roomId: 'r' });
    expect(text).toContain('scripts/a.sql');
  });
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd /Users/stbearangel/dev/AiProject/momo-plugin && npx vitest run tests/db-pro/tools.test.mjs`
Expected: 新用例失败（无 `script_path` / 无映射 / dryrun 未截断 / 无 file_changed 分支）。

- [ ] **Step 3: 实现工具面**

`tools/index.js`：

1. `script_execute` 定义改为：

```js
{
  name: 'script_execute',
  description: '执行 SQL 脚本（多语句，支持 DELIMITER/存储过程/会话变量/事务）。脚本来源二选一：script 传正文（≤2MB）；script_path 传当前工作空间内的脚本文件路径（≤32MB，相对工作空间根或绝对路径）。不直接执行——创建脚本级人工批准请求；批准后脚本在后台运行。先调 script_status 轮询结果。回执区分「语句成功」与「业务成功」（业务失败 = 语句全过但脚本内回滚，失败标记输出直接透传）。dryrun:true 做静态分析 + 连库预检（表存在性/列匹配/唯一键冲突预演/collation，分级告警不阻断）。幂等由脚本自身保证，工具不重复判断。',
  inputSchema: {
    type: 'object',
    properties: {
      connection: { type: 'string', description: '连接名（必填）' },
      script: { type: 'string', description: '脚本正文（与 script_path 二选一；≤2MB）' },
      script_path: { type: 'string', description: '当前工作空间内的脚本文件路径（与 script 二选一；相对工作空间根或绝对路径，≤32MB）' },
      on_error: { type: 'string', enum: ['abort', 'continue'], description: '失败策略（省略 abort=失败即停）' },
      dryrun: { type: 'boolean', description: 'true=只做静态分析并返回语句清单' },
    },
    required: ['connection'],
  },
}
```

2. 顶部常量：

```js
const DRYRUN_MAX_ITEMS = 200;
```

3. `execute` 内、`const mapped = { ...args };` 之后加映射：

```js
if (Object.prototype.hasOwnProperty.call(mapped, 'script_path')) {
  if (typeof mapped.script_path === 'string' && mapped.script_path !== '') {
    const wsFs = toolCtx?.wsFs;
    if (!wsFs || typeof wsFs.assertInWorkspace !== 'function') {
      throw new Error('script_path 需要工作空间文件沙箱（宿主未注入 wsFs）——请改用 script 正文');
    }
    mapped.scriptPath = wsFs.assertInWorkspace(mapped.script_path);
    mapped.workspaceDir = toolCtx.workspaceDir;
  }
  delete mapped.script_path;
}
```

4. `render('script_execute')` 的 dryrun 分支：

```js
const statements = res.statements ?? [];
const lines = statements.slice(0, DRYRUN_MAX_ITEMS)
  .map((s) => `${s.idx}. [${s.cls}] L${s.line} ${s.keyword}${s.tables?.length ? ` → ${s.tables.join(',')}` : ''}`);
const stmtNote = statements.length > DRYRUN_MAX_ITEMS
  ? `\n…（共 ${statements.length} 条语句，仅列出前 ${DRYRUN_MAX_ITEMS} 条）` : '';
const fileNote = res.scriptFilePath ? ` · 文件 ${res.scriptFilePath}` : '';
const head = `静态分析（未执行）：${statements.length} 条语句${fileNote}${res.scriptNo ? ` · 脚本号 ${res.scriptNo}` : ''}\n${lines.join('\n')}${stmtNote}`;
```

预检项：

```js
const allItems = pc.items ?? [];
const pcLines = allItems.slice(0, DRYRUN_MAX_ITEMS).map((x) => `[${x.level}] ${x.message}`);
const itemNote = allItems.length > DRYRUN_MAX_ITEMS
  ? `\n…（共 ${allItems.length} 条预检项，仅列出前 ${DRYRUN_MAX_ITEMS} 条）` : '';
return `${head}\n预检（连库，分级告警不阻断）${pcLines.length === 0 ? '：无异常项' : `：\n${pcLines.join('\n')}${itemNote}`}`;
```

非 dryrun 提交文案：

```js
const fileNote = res.scriptFilePath ? ` · 文件 ${res.scriptFilePath}` : '';
return `脚本执行请求已创建（requestId: ${res.requestId}，${res.summary?.statementCount ?? '?'} 条语句${fileNote}${res.scriptNo ? ` · 脚本号 ${res.scriptNo}` : ''}），等待用户批准。批准/拒绝后我会被自动唤醒继续——届时调用 script_status 查询结果。批准前不会执行任何语句。`;
```

5. `script_status` 渲染加分支（放在 `executed` 之前）：

```js
if (res.status === 'file_changed') return `脚本未执行：${res.note ?? '脚本文件在批准后已变化或不可读——请核对文件后重新发起'}`;
```

6. `script_status` 工具描述追加：

```text
file_changed（脚本文件在批准后变化或不可读——本次未执行，需重新发起）
```

7. `script_history` 渲染行：

```js
return res.entries.map((e) => `- ${new Date(e.at).toISOString()} ${e.connection}${e.scriptFilePath ? ` · ${e.scriptFilePath}` : ''} ${e.scriptNo ?? '-'} ${e.result}${e.failedAtIndex ? ` @第${e.failedAtIndex}条` : ''}${e.errorSummary ? `（${e.errorSummary}）` : ''}`).join('\n');
```

- [ ] **Step 4: 跑测试确认通过**

Run: `cd /Users/stbearangel/dev/AiProject/momo-plugin && npx vitest run tests/db-pro/tools.test.mjs tests/db-pro/script-state.test.mjs`
Expected: 两个文件全部 PASS。

- [ ] **Step 5: 提交**

```bash
cd /Users/stbearangel/dev/AiProject/momo-plugin
git add plugins/db-pro/tools/index.js tests/db-pro/tools.test.mjs
git commit -m "feat(db-pro): script_execute 支持工作空间脚本路径与 dryrun 输出截断"
```

---

### Task 4: 文档与版本

**Files:**
- Modify: `momo-plugin/plugins/db-pro/README.md`
- Modify: `momo-plugin/plugins/db-pro/skills/db-usage/SKILL.md`
- Modify: `momo-plugin/plugins/db-pro/momo-plugin.json`
- Modify: `momo-plugin/plugins/db-pro/package.json`

**Interfaces:**
- Consumes: Task 1–3 的最终行为。
- Produces: 用户可见说明与插件版本 `0.4.0`。

- [ ] **Step 1: 更新 README 与 SKILL**

`README.md` 的「脚本执行通道」小节补一条，并把限额行改准：

```md
- 大脚本走 `script_path`：传当前工作空间内的脚本文件路径（≤32MB，相对或绝对），工具不读正文；批准后执行前会校验文件 `sha256`，文件在批准后变化则拒绝执行、需重新发起。
```

```md
- 限额：内联 `script` ≤ 2MB、`script_path` 文件 ≤ 32MB、语句 ≤ 10000、整脚本超时缺省 600s（`script_timeout_ms`）。
```

`skills/db-usage/SKILL.md`：

- 工具面补：

```md
- 脚本：`script_execute`（正文 ≤2MB 或工作空间内 `script_path` ≤32MB；两段式人工批准）
```

- 姿势补第 6 条：

```md
6. 几 MB 的种子 / 迁移脚本先落到工作空间文件，用 `script_execute` 的 `script_path` 执行——不要把脚本正文读进上下文；批准后文件若变化，执行会被拒绝并需重新发起。
```

- [ ] **Step 2: 版本号**

`momo-plugin.json` 与 `package.json` 的 `"version": "0.3.0"` → `"0.4.0"`（沿用 92224a1 的同步发版约定）。

- [ ] **Step 3: 跑测试**

Run: `cd /Users/stbearangel/dev/AiProject/momo-plugin && npx vitest run tests/db-pro/tools.test.mjs tests/db-pro/script-state.test.mjs`
Expected: 全部 PASS。

- [ ] **Step 4: 提交**

```bash
cd /Users/stbearangel/dev/AiProject/momo-plugin
git add plugins/db-pro/README.md plugins/db-pro/skills/db-usage/SKILL.md plugins/db-pro/momo-plugin.json plugins/db-pro/package.json
git commit -m "docs(db-pro): 补充脚本文件路径用法；0.3.0 → 0.4.0"
```

---

### Task 5: 宿主审批卡回归测试（仅测试，零运行时改动）

**Files:**
- Test: `moo-studio/renderer/src/components/im/HumanRequestPanel.test.tsx`

**Interfaces:**
- Consumes: Task 1 的 path payload 形状（`db` 带 `connection` / `sql` / `opClass`，无 `script`）。
- Produces: 宿主审批卡对路径脚本 payload 的回归锁。

- [ ] **Step 1: 写测试**

在 `HumanRequestPanel.test.tsx` 的 `describe('HumanRequestPanel — tool_gate 卡', ...)` 内追加：

```tsx
it('db-pro 路径脚本 gate（payload 无 script 全文）→ 渲染连接、元数据与 SQL 头部', async () => {
  const payload = JSON.stringify({
    db: {
      kind: 'script',
      connection: 'erp_dev',
      sql: '-- 脚本文件：scripts/a.sql（3.2 MB · sha256 1a2b3c4d5e6f）\n-- 语句：2 · session×1 · insert×1\nSET @__script_no = \'S1\';\nSELECT 1;',
      opClass: 'script',
      scriptPath: '/abs/ws/scripts/a.sql',
      workspaceDir: '/abs/ws',
      scriptFilePath: 'scripts/a.sql',
      scriptHash: 'a'.repeat(64),
      scriptSize: 1234,
      onError: 'abort',
      summary: {},
      scriptNo: 'S1',
    },
  });
  listMock.mockResolvedValue([
    makeRow({ id: 'req-db-path', kind: 'tool_gate', title: '脚本执行：a.sql · erp_dev · 2 语句', payloadJson: payload }),
  ]);
  await mountPanel();

  expect(screen.getByText(/script 写请求 · 连接 erp_dev/)).toBeInTheDocument();
  expect(screen.getByText(/-- 脚本文件：scripts\/a\.sql/)).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '允许本次' })).toBeInTheDocument();
});
```

- [ ] **Step 2: 跑测试确认通过**

Run: `cd /Users/stbearangel/dev/AiProject/moo-studio/renderer && npx pnpm@9.0.0 vitest run src/components/im/HumanRequestPanel.test.tsx`
Expected: 全部 PASS（生产代码未改）。

- [ ] **Step 3: 提交**

```bash
cd /Users/stbearangel/dev/AiProject/moo-studio
git add renderer/src/components/im/HumanRequestPanel.test.tsx
git commit -m "test(renderer): 锁定 db-pro 路径脚本审批卡的 payload 兼容"
```

---

### Task 6: 全量验证与消费面矩阵回填

**Files:**
- Modify: `.omo/feature-matrices/2026-12-10-db-pro-script-file-execution.md`（gitignored，不提交）

**Interfaces:**
- Consumes: Task 1–5 的测试结果。
- Produces: W5 验收证据（命令 + 通过文件数 / 用例数）。

- [ ] **Step 1: 跑 db-pro 单元测试全量**

Run: `cd /Users/stbearangel/dev/AiProject/momo-plugin && npx vitest run tests/db-pro/`
Expected: 全部 PASS（Docker 集成用例按既有环境开关跳过或通过）。

- [ ] **Step 2: 跑宿主回归**

Run: `cd /Users/stbearangel/dev/AiProject/moo-studio/renderer && npx pnpm@9.0.0 vitest run src/components/im/HumanRequestPanel.test.tsx`
Expected: 全部 PASS。

- [ ] **Step 3: 回填矩阵 W5**

把两条命令的汇总行、测试文件名与新增用例名写进矩阵「W5 验收回填」节，逐条对应行 19–23。矩阵文件在 `.omo`（gitignored），不要 `git add`。

---

## 自检记录

- **Spec 覆盖**：路径解析（Task 3）、读取 / 哈希 / payload / dryrun 投影（Task 1）、执行前校验与 `file_changed`（Task 2）、dryrun 渲染截断（Task 3）、文档 / 版本（Task 4）、宿主审批卡回归（Task 5）、全量验证与矩阵回填（Task 6）。
- **类型 / 命名一致**：工具入参 `script_path` → service `scriptPath`；payload 字段 `scriptPath` / `workspaceDir` / `scriptFilePath` / `scriptHash` / `scriptSize`；状态 `file_changed`；历史 `stale`。
- **Review Focus 落点**：第 1 条 → Task 3 越界用例；第 2 条 → Task 2 修改 / 删除用例；第 3 条 → Task 1 / 2 既有内联用例与返回形状；第 4 条 → Task 3 dryrun 截断用例；第 5 条 → Task 5 宿主用例。
- **比例**：本计划约 470 行，设计约 190 行；代码块以测试断言与签名为主，不含完整实现正文。
