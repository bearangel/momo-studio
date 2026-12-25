# 预置团队「就绪即补位」实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让新建工作空间与「模型绑定来源就绪」的现成入口自动补齐 4 个预置智能体与「山海小队」，不再需要重启 App 或手动逐个加入。

**Architecture:** 保留 `preset-team-bootstrap.ts` 的一次性 flag 与 `assemblePresetTeam` 编排层；新增一个运行期触发包装入口（引导未完成门禁 + 全局串行队列 + 同工作空间单飞 + `resource:changed` 广播），挂在 `workspace:create` / `settings:updateGlobal` / `workspace:setDefaultAgent` / `agent:enablePreset` 四个既有 IPC handler 上。启动与 onboarding applyPlan 两处既有触发不变。

**Tech Stack:** TypeScript strict、Electron 主进程（CommonJS）、better-sqlite3、Vitest（Electron 二进制 node 模式，经 `electron/scripts/test.mjs`）。

**Spec:** `docs/specs/2026-12-25-preset-team-auto-provision-design.md`（上游 `docs/specs/2026-11-30-builtin-shanhai-team-design.md` §7.2）

## Global Constraints

- 所有代码注释、文档使用中文；代码标识符保持英文。
- TypeScript strict：禁止 `any`、`@ts-ignore`、`as any`。
- 三处 `package.json` 版本号一律不动（特性提交不抬版本）；Conventional Commits。
- electron 测试必须经 `cd electron && node scripts/test.mjs <测试文件>` 运行（Electron ABI 二进制；不要用裸 vitest）。
- 工作区已有其他未提交改动（如 `renderer/src/components/im/MessageList.tsx` 等）：**禁止 `git add -A` / `git add .`**，只 `git add` 本任务涉及的精确文件路径。
- 保留一次性 flag（`shanhaiPreset:<wsId>`）：flag 置位后永不再跑；无绑定来源不置 flag；失败不置 flag。
- 不预启动 runtime、不改写 `last_running`；渲染层零改动（复用既有 `resource:changed` 推送）。
- 引导未完成门禁：新增运行期触发在 `readOnboardingStatus() === 'pending'` 时直接跳过；`onboarding:applyPlan` 与启动两处既有触发不受此门禁影响。
- 不修改 `createWorkspace` / `updateGlobalSettings` 等数据层函数本体，只在 IPC handler 接线。

## Review Focus

- 并发触发同一工作空间（如设置默认模型的同时设默认 agent）→ 期望只建一支「山海小队」、只触发一次 `assemblePresetTeam`，不出现重复团队成员。
- `onboarding.status` 缺行 / 畸形（`readOnboardingStatus()` 回 `pending`）→ 运行期触发应安静跳过、不抛错、不提前落位。
- 补位失败（YAML 缺失 / DB 错误）或无绑定来源 → 不置 flag、不广播、不影响 `workspace:create` / `settings:updateGlobal` / `workspace:setDefaultAgent` / `agent:enablePreset` 的原返回值与成功语义。
- 无关设置 patch（不含 `defaultChatModel`）或 `workspace:setDefaultAgent(..., null)` 清除 → 不得误触发补位。
- 同名「山海小队」已存在或 flag 已置 → 只置 flag / 直接跳过，不广播、不改动既有团队成员集。

---

### Task 1: 消费面矩阵（W1–W4）落盘

按 `momo-feature-scope-rules` 在写产品代码前落盘消费面矩阵（`.omo/` 被 gitignore，不提交）。

**Files:**
- Create: `.omo/feature-matrices/2026-12-25-preset-team-auto-provision.md`

- [ ] **Step 1: 跑三锚枚举并收集输出**

Run：
```bash
rg -n "ensureShanhaiTeamForWorkspace|ensureShanhaiTeamsBootstrapped|preset-team-bootstrap|shanhaiPreset:" electron/src renderer/src --glob '!*.test.*'
rg -n "readOnboardingStatus|onboarding\.status|resolvePresetBindingSource|fromWorkspaceDefault|fromGlobalDefault" electron/src --glob '!*.test.*'
rg -n "workspace:create|settings:updateGlobal|workspace:setDefaultAgent|agent:enablePreset|resource:changed|initResourceChanged|loadMembers\(|loadTeams\(" electron/src renderer/src --glob '!*.test.*'
```

- [ ] **Step 2: 写矩阵文件**

文件包含：背景一句话、W1 消费点清单（每条 `文件:行` + 分类：触发入口 / 数据通路 / 展示面 / 编辑器 / 装配链）、四类展示面（资源目录页 / 选择器候选列表 / 命令与 @ 引用入口 / 各编辑器）逐类一行 + 三列生命周期（新建 / 存量 / builtin 只读），每格写「改 / 不改 + 理由」；写「反查」节（W3 差集，可为空但需显式写「反查差集为空」）；写「门禁」节（W4 八项是非题逐项回答 + 指向矩阵行）。

- [ ] **Step 3: 确认 W4 八项无「否」**

若有「否」，补全矩阵后再进入 Task 2（矩阵文件不需 git 提交）。

---

### Task 2: bootstrap 模块新增运行期触发入口

**Files:**
- Modify: `electron/src/main/agent/preset-team-bootstrap.ts`
- Test: `electron/tests/agent/preset-team-bootstrap.test.ts`

**Interfaces:**
- Consumes: 既有 `ensureShanhaiTeamForWorkspace(workspaceId: string, trigger: ShanhaiEnsureTrigger)`、`ShanhaiEnsureOutcome`、`bootstrapWorkspace`、`listWorkspaces`、`getDb`；新增导入 `readOnboardingStatus(): OnboardingStatus`（`../onboarding/status`）与 `broadcastResourceChanged(): void`（`../resource/changed-emit`）。
- Produces:
  - `export type ShanhaiReadyTrigger = 'workspace-created' | 'model-ready' | 'default-agent' | 'preset-enabled'`
  - `export type ShanhaiEnsureTrigger = 'startup' | 'onboarding' | ShanhaiReadyTrigger`
  - `export async function ensureShanhaiTeamWhenReady(workspaceId: string, trigger: ShanhaiReadyTrigger): Promise<ShanhaiEnsureOutcome | null>`
  - `export async function ensureShanhaiTeamsForReadyWorkspaces(trigger: ShanhaiReadyTrigger): Promise<void>`

- [ ] **Step 1: 写失败测试（追加到 `preset-team-bootstrap.test.ts`）**

在文件顶部新增 mock（与既有 `vi.mock(normalize preset-team)` 并列）：
```ts
vi.mock('../../src/main/resource/changed-emit', () => ({ broadcastResourceChanged: vi.fn() }));
```
新增导入：`broadcastResourceChanged`（`../../src/main/resource/changed-emit`）、`markOnboardingDone`（`../../src/main/onboarding/status`）、`ensureShanhaiTeamWhenReady` / `ensureShanhaiTeamsForReadyWorkspaces`；`beforeEach` 里 `vi.mocked(broadcastResourceChanged).mockClear()`；在文件末尾（既有「结构锁」describe 之后）追加：

```ts
describe('ensureShanhaiTeamWhenReady — 运行期触发', () => {
  it('门禁：onboarding pending（无 status 行 / 畸形值）→ 跳过、零调用、不置 flag、不广播', async () => {
    await seedDefaultAgent(WS_ID, 'def-gate', 'gate', { providerId: 'prov-a', modelName: 'm' });
    await expect(ensureShanhaiTeamWhenReady(WS_ID, 'workspace-created')).resolves.toBeNull();
    expect(assembleSpy).not.toHaveBeenCalled();
    expect(readFlagRaw(WS_ID)).toBeNull();
    expect(broadcastResourceChanged).not.toHaveBeenCalled();
    // 畸形值同样按 pending（readOnboardingStatus 容错口径）→ 仍然跳过
    getDb().prepare(
      `INSERT INTO kv_store (key, value, updated_at) VALUES ('onboarding.status', 'not-json{', datetime('now'))`,
    ).run();
    await expect(ensureShanhaiTeamWhenReady(WS_ID, 'workspace-created')).resolves.toBeNull();
    expect(assembleSpy).not.toHaveBeenCalled();
    expect(broadcastResourceChanged).not.toHaveBeenCalled();
  });

  it('就绪 + 有绑定来源 → 就位、置 flag、广播一次；再触发 alreadyDone 不广播', async () => {
    markOnboardingDone(true);
    await seedDefaultAgent(WS_ID, 'def-ready', 'ready', { providerId: 'prov-a', modelName: 'm' });
    await expect(ensureShanhaiTeamWhenReady(WS_ID, 'workspace-created')).resolves.toBe('created');
    expect(listTeams(WS_ID)).toHaveLength(1);
    expect(listMembers(WS_ID)).toHaveLength(5);
    expect(isShanhaiPresetDone(WS_ID)).toBe(true);
    expect(broadcastResourceChanged).toHaveBeenCalledTimes(1);
    await expect(ensureShanhaiTeamWhenReady(WS_ID, 'model-ready')).resolves.toBe('alreadyDone');
    expect(broadcastResourceChanged).toHaveBeenCalledTimes(1);
  });

  it('无绑定来源 → noBinding、不置 flag、不广播', async () => {
    markOnboardingDone(true);
    await expect(ensureShanhaiTeamWhenReady(WS_ID, 'model-ready')).resolves.toBe('noBinding');
    expect(assembleSpy).not.toHaveBeenCalled();
    expect(readFlagRaw(WS_ID)).toBeNull();
    expect(broadcastResourceChanged).not.toHaveBeenCalled();
  });

  it('同名团队已存在（existing）→ 只置 flag、不广播', async () => {
    markOnboardingDone(true);
    const picked = await seedDefaultAgent(WS_ID, 'def-exist', 'exist', { providerId: 'prov-a', modelName: 'm' });
    seedCustomDef('def-other', 'other');
    const other = await addMember(WS_ID, 'def-other', 'agent-other-x');
    createTeam(WS_ID, '山海小队', '🚀', [picked, other.instanceId], picked);
    await expect(ensureShanhaiTeamWhenReady(WS_ID, 'workspace-created')).resolves.toBe('existing');
    expect(isShanhaiPresetDone(WS_ID)).toBe(true);
    expect(broadcastResourceChanged).not.toHaveBeenCalled();
  });

  it('同 ws 并发两次 → 单飞合并：assemble 恰一次、一支团队、广播一次', async () => {
    markOnboardingDone(true);
    await seedDefaultAgent(WS_ID, 'def-sf', 'sf', { providerId: 'prov-a', modelName: 'm' });
    const [a, b] = await Promise.all([
      ensureShanhaiTeamWhenReady(WS_ID, 'workspace-created'),
      ensureShanhaiTeamWhenReady(WS_ID, 'model-ready'),
    ]);
    expect([a, b]).toEqual(['created', 'created']);
    expect(assembleSpy).toHaveBeenCalledTimes(1);
    expect(listTeams(WS_ID)).toHaveLength(1);
    expect(broadcastResourceChanged).toHaveBeenCalledTimes(1);
  });

  it('跨 ws 全局串行：第二个工作空间必须等第一个补位任务结束才开始', async () => {
    markOnboardingDone(true);
    await seedDefaultAgent(WS_ID, 'def-s1', 's1', { providerId: 'prov-a', modelName: 'm' });
    seedWorkspace('ws-boot-2', '预置测试空间2');
    await seedDefaultAgent('ws-boot-2', 'def-s2', 's2', { providerId: 'prov-a', modelName: 'm' });
    const original = assembleSpy.getMockImplementation()!;
    let active = 0;
    let maxActive = 0;
    let started = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    try {
      assembleSpy.mockImplementation(async (...args) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        started += 1;
        try {
          if (started === 1) await gate;
          return await original(...args);
        } finally {
          active -= 1;
        }
      });
      const p1 = ensureShanhaiTeamWhenReady(WS_ID, 'workspace-created');
      const p2 = ensureShanhaiTeamWhenReady('ws-boot-2', 'workspace-created');
      await new Promise((r) => setTimeout(r, 10));
      expect(started).toBe(1);
      release();
      await Promise.all([p1, p2]);
      expect(maxActive).toBe(1);
      expect(listTeams(WS_ID)).toHaveLength(1);
      expect(listTeams('ws-boot-2')).toHaveLength(1);
    } finally {
      assembleSpy.mockImplementation(original);
    }
  });

  it('补位失败 → 返回 failed、不置 flag、不广播、不上抛', async () => {
    markOnboardingDone(true);
    await seedDefaultAgent(WS_ID, 'def-fail', 'fail', { providerId: 'prov-a', modelName: 'm' });
    assembleSpy.mockImplementationOnce(async () => {
      throw new Error('boom');
    });
    await expect(ensureShanhaiTeamWhenReady(WS_ID, 'preset-enabled')).resolves.toBe('failed');
    expect(readFlagRaw(WS_ID)).toBeNull();
    expect(broadcastResourceChanged).not.toHaveBeenCalled();
  });
});

describe('ensureShanhaiTeamsForReadyWorkspaces — 全量补位', () => {
  it('引导已结束 + 全局默认模型 → 所有未预置工作空间逐个就位；pending 时零调用', async () => {
    updateGlobalSettings({ defaultChatModel: { providerId: 'prov-a', modelId: 'm' } });
    seedWorkspace('ws-boot-2', '预置测试空间2');
    await ensureShanhaiTeamsForReadyWorkspaces('model-ready');
    expect(assembleSpy).not.toHaveBeenCalled(); // 默认 status 仍是 pending

    markOnboardingDone(true);
    await ensureShanhaiTeamsForReadyWorkspaces('model-ready');
    expect(listTeams(WS_ID)).toHaveLength(1);
    expect(listTeams('ws-boot-2')).toHaveLength(1);
    expect(broadcastResourceChanged).toHaveBeenCalledTimes(2);
  });
});
```

> 实现时补齐「同名团队已存在」用例的种子成员（`createTeam(WS_ID, '山海小队', '🚀', [picked, other], picked)`，`other` 用 `seedCustomDef` + `addMember` 造出）；`seedDefaultAgent` 返回的 `picked` 是队长。

- [ ] **Step 2: 跑测试确认失败**

Run：`cd electron && node scripts/test.mjs tests/agent/preset-team-bootstrap.test.ts`
Expected：FAIL —— `ensureShanhaiTeamWhenReady` / `ensureShanhaiTeamsForReadyWorkspaces` 未导出（或其他失败：尚未实现）。

- [ ] **Step 3: 实现 bootstrap 运行期入口**

在 `electron/src/main/agent/preset-team-bootstrap.ts`：
1. 新增导入 `readOnboardingStatus`、`broadcastResourceChanged`。
2. 把 `ShanhaiEnsureTrigger` 改为：
```ts
export type ShanhaiReadyTrigger =
  | 'workspace-created'
  | 'model-ready'
  | 'default-agent'
  | 'preset-enabled';

export type ShanhaiEnsureTrigger = 'startup' | 'onboarding' | ShanhaiReadyTrigger;
```
`TRIGGER_LABEL` 补齐六项（`workspace-created: '建空间预置'`、`model-ready: '默认模型就绪预置'`、`default-agent: '默认智能体就绪预置'`、`preset-enabled: '预设启用后就位'`；既有两项保持原字面量）。
3. 文件末尾（既有 `ensureShanhaiTeamsBootstrapped` 之后）新增模块级 `let readyQueue: Promise<void> = Promise.resolve();` 与 `const readyInFlight = new Map<string, Promise<ShanhaiEnsureOutcome | null>>();` 及两个导出函数，语义按下面约束实现：
   - `ensureShanhaiTeamWhenReady(workspaceId, trigger)`：
     - 读 `readOnboardingStatus()`；为 `'pending'` 直接返回 `null`（不调用 ensure、不置 flag、不广播）；读取异常 catch 记 warn 并返回 `null`（永不上抛）。
     - 同 `workspaceId` 已有进行中 promise（`readyInFlight`）→ 直接返回它（单飞）。
     - 否则把任务挂到 `readyQueue` 尾部串行执行：`await ensureShanhaiTeamForWorkspace(workspaceId, trigger)`；`outcome === 'created'` 时调 `broadcastResourceChanged()`（包 try/catch，广播失败只 warn）；任务内任何异常 catch 记 warn 并返回 `null`；`finally` 清理 `readyInFlight`（仅当映射仍指向本次 promise）；`readyQueue` 链上吞掉拒绝以保证队列不断。
   - `ensureShanhaiTeamsForReadyWorkspaces(trigger)`：先做一次 pending 门禁（pending 直接 return，读异常 warn + return）；`listWorkspaces()`（异常 warn + return）；按顺序 `for (const ws of workspaces) await ensureShanhaiTeamWhenReady(ws.id, trigger)`。
   - 不改 `ensureShanhaiTeamForWorkspace` / `ensureShanhaiTeamsBootstrapped` 的既有行为与调用顺序（结构锁 17 仍须通过：新函数不得调用 `bootstrapWorkspace(`）。
   - 更新文件头注释的「两个触发面」为「启动 / onboarding / 运行期就绪触发」并说明门禁与串行 / 单飞。

- [ ] **Step 4: 跑测试确认通过（含既有结构锁）**

Run：`cd electron && node scripts/test.mjs tests/agent/preset-team-bootstrap.test.ts`
Expected：PASS（全文件用例通过；既有 1–17 结构锁不红）。

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/agent/preset-team-bootstrap.ts electron/tests/agent/preset-team-bootstrap.test.ts
git commit -m "feat: 预置团队新增运行期就绪触发入口（引导门禁 / 串行单飞 / 资源刷新广播）"
```

---

### Task 3: workspace IPC 接线（建空间 / 设默认 agent）

**Files:**
- Modify: `electron/src/main/workspace/ipc.handlers.ts`
- Test: `electron/tests/workspace/preset-auto-provision.test.ts`（新建）

**Interfaces:**
- Consumes: Task 2 的 `ensureShanhaiTeamWhenReady(workspaceId, trigger: ShanhaiReadyTrigger): Promise<ShanhaiEnsureOutcome | null>`。
- Produces: `workspace:create` 返回前完成补位（仅 `created` 后随应答可见）、`workspace:setDefaultAgent` 设非空成员后补位；两 handler 返回值形状不变（`workspace:create` 返回 `Workspace`，`setDefaultAgent` 返回 `{ ok: true }`）。

- [ ] **Step 1: 写失败测试（新建 `electron/tests/workspace/preset-auto-provision.test.ts`）**

顶部 mock 与夹具（照 `switch-notify.test.ts` 的 ipcMain 捕获 + `preset-team.test.ts` 的真 DB / 真 YAML）：
```ts
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const handlers = vi.hoisted(() => new Map<string, (event: unknown, ...args: unknown[]) => unknown>());
vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => {
      handlers.set(channel, fn);
    },
  },
}));
vi.mock('../../src/main/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { runMigrations, closeDb, getDb } from '../../src/main/storage/db';
import { setBuiltinAgentsDir, clearBuiltinSuggestionsForTest } from '../../src/main/agent/builtin';
import { registerWorkspaceHandlers } from '../../src/main/workspace/ipc.handlers';
import { getWorkspace } from '../../src/main/workspace/crud';
import { markOnboardingDone } from '../../src/main/onboarding/status';
import { updateGlobalSettings } from '../../src/main/settings/crud';
import { addMember, listMembers } from '../../src/main/agent/crud';
import { listTeams } from '../../src/main/agent/team';
import { isShanhaiPresetDone } from '../../src/main/agent/preset-team-bootstrap';
import type { Workspace } from '../../src/main/workspace/types';
```
夹具：`AGENTS_DIR = path.resolve(__dirname, '../../resources/agents')`；`beforeEach` 建 tmpRoot、设 `AP_USER_DATA_DIR`、`runMigrations()`、`clearBuiltinSuggestionsForTest()`、`setBuiltinAgentsDir(AGENTS_DIR)`、裸 SQL 种供应商 `prov-a`（同 `preset-team-bootstrap.test.ts` 的 `seedProvider`）、`handlers.clear()`、`registerWorkspaceHandlers()`；`afterEach` 关库 / 清 YAML 目录 / 清 suggestions / 删 tmpRoot / 删 env。

用例：
```ts
it('workspace:create 已配置默认模型 → 应答返回前 4 人 + 山海小队已就位', async () => {
  markOnboardingDone(true);
  updateGlobalSettings({ defaultChatModel: { providerId: 'prov-a', modelId: 'm' } });
  const ws = (await handlers.get('workspace:create')!(null, {
    name: '新空间',
    directoryPath: path.join(tmpRoot, 'ws-create'),
  })) as Workspace;
  const members = listMembers(ws.id);
  expect(members).toHaveLength(4);
  expect(members.map((m) => m.agentDefinitionId).sort()).toEqual([
    'builtin-general-assistant', 'builtin-kaiming', 'builtin-yinglong', 'builtin-zouwu',
  ]);
  const teams = listTeams(ws.id);
  expect(teams).toHaveLength(1);
  expect(teams[0]!.name).toBe('山海小队');
  expect(teams[0]!.members).toHaveLength(4);
  const momo = members.find((m) => m.agentDefinitionId === 'builtin-general-assistant')!;
  expect(teams[0]!.leaderInstanceId).toBe(momo.instanceId);
  expect(getWorkspace(ws.id)?.defaultAgentInstanceId).toBe(momo.instanceId);
  expect(isShanhaiPresetDone(ws.id)).toBe(true);
});

it('workspace:create 无绑定来源 → 不建成员 / 团队、不置 flag，ws 正常返回', async () => {
  markOnboardingDone(true);
  const ws = (await handlers.get('workspace:create')!(null, {
    name: '空空间', directoryPath: path.join(tmpRoot, 'ws-empty'),
  })) as Workspace;
  expect(ws.name).toBe('空空间');
  expect(listMembers(ws.id)).toEqual([]);
  expect(listTeams(ws.id)).toEqual([]);
  expect(isShanhaiPresetDone(ws.id)).toBe(false);
});

it('workspace:create 引导未完成（pending）→ 即使有默认模型也不提前落位', async () => {
  updateGlobalSettings({ defaultChatModel: { providerId: 'prov-a', modelId: 'm' } });
  const ws = (await handlers.get('workspace:create')!(null, {
    name: '引导中', directoryPath: path.join(tmpRoot, 'ws-onboarding'),
  })) as Workspace;
  expect(listMembers(ws.id)).toEqual([]);
  expect(listTeams(ws.id)).toEqual([]);
  expect(isShanhaiPresetDone(ws.id)).toBe(false);
});

it('workspace:setDefaultAgent 设为有模型的成员 → 补齐 4 个预置与山海小队', async () => {
  markOnboardingDone(true);
  const wsId = 'ws-default-agent';
  getDb().prepare(
    `INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES (?, '默认', '/tmp', '@o')`,
  ).run(wsId);
  getDb().prepare(
    `INSERT INTO agent_definitions (id, name, slug, version, system_prompt, model_name, model_provider_id)
     VALUES ('cust-def', '自定义', 'cust', '1', 'p', 'm', 'prov-a')`,
  ).run();
  const custom = await addMember(wsId, 'cust-def', 'agent-cust');
  await expect(
    handlers.get('workspace:setDefaultAgent')!(null, wsId, custom.instanceId),
  ).resolves.toEqual({ ok: true });
  expect(listMembers(wsId)).toHaveLength(5); // 自定义 1 + 预置 4
  const teams = listTeams(wsId);
  expect(teams).toHaveLength(1);
  expect(teams[0]!.name).toBe('山海小队');
  expect(teams[0]!.members.map((m) => m.agentDefinitionId).sort()).toEqual([
    'builtin-general-assistant', 'builtin-kaiming', 'builtin-yinglong', 'builtin-zouwu',
  ]);
  expect(getWorkspace(wsId)?.defaultAgentInstanceId).toBe(custom.instanceId);
  expect(isShanhaiPresetDone(wsId)).toBe(true);
});

it('workspace:setDefaultAgent 传 null 清除 → 不触发补位', async () => {
  markOnboardingDone(true);
  updateGlobalSettings({ defaultChatModel: { providerId: 'prov-a', modelId: 'm' } });
  const wsId = 'ws-clear-default';
  getDb().prepare(
    `INSERT INTO workspaces (id, name, directory_path, owner_id) VALUES (?, '清空', '/tmp', '@o')`,
  ).run(wsId);
  await expect(
    handlers.get('workspace:setDefaultAgent')!(null, wsId, null),
  ).resolves.toEqual({ ok: true });
  expect(listMembers(wsId)).toEqual([]);
  expect(listTeams(wsId)).toEqual([]);
  expect(isShanhaiPresetDone(wsId)).toBe(false);
});
```

- [ ] **Step 2: 跑测试确认失败**

Run：`cd electron && node scripts/test.mjs tests/workspace/preset-auto-provision.test.ts`
Expected：FAIL —— 第一/四条断言成员数为 0（未接线）。

- [ ] **Step 3: 接线 workspace handler**

在 `electron/src/main/workspace/ipc.handlers.ts`：
- 新增导入：`import { ensureShanhaiTeamWhenReady } from '../agent/preset-team-bootstrap';`
- `workspace:create` handler：`const ws = await createWorkspace(input, 'owner');` 之后、`emitPluginEvent(...)` 之前加 `await ensureShanhaiTeamWhenReady(ws.id, 'workspace-created');`。
- `workspace:setDefaultAgent` handler：`setDefaultAgent(workspaceId, instanceId);` 之后加：
```ts
if (instanceId !== null) {
  await ensureShanhaiTeamWhenReady(workspaceId, 'default-agent');
}
```
- 两处不改 handler 的返回形状与抛错逻辑（`ensureShanhaiTeamWhenReady` 自身永不上抛）。

- [ ] **Step 4: 跑测试确认通过**

Run：`cd electron && node scripts/test.mjs tests/workspace/preset-auto-provision.test.ts`
Expected：PASS（5 条用例全过）。

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/workspace/ipc.handlers.ts electron/tests/workspace/preset-auto-provision.test.ts
git commit -m "feat: 建工作空间与设默认智能体时自动补齐预置团队"
```

---

### Task 4: settings IPC 接线（默认模型写入触发全量补位）

**Files:**
- Modify: `electron/src/main/settings/ipc.handlers.ts`
- Test: `electron/tests/settings/preset-auto-provision.test.ts`（新建）

**Interfaces:**
- Consumes: Task 2 的 `ensureShanhaiTeamsForReadyWorkspaces(trigger: ShanhaiReadyTrigger): Promise<void>`。
- Produces: `settings:updateGlobal` handler 变为 async；返回值仍是 `getGlobalSettings()` 形状；仅当 `patch?.defaultChatModel` 为真值时调用一次 `await ensureShanhaiTeamsForReadyWorkspaces('model-ready')`。

- [ ] **Step 1: 写失败测试（新建 `electron/tests/settings/preset-auto-provision.test.ts`）**

顶部 mock（ipcMain 捕获 + logger 静音）与夹具（tmp AP_USER_DATA_DIR、`runMigrations`、`setBuiltinAgentsDir(AGENTS_DIR)`、种供应商 `prov-a`；`registerSettingsIpc()` 捕获 `settings:updateGlobal`）。写 4 条用例：
```ts
it('settings:updateGlobal 写入 defaultChatModel → 所有未预置工作空间补位', async () => {
  markOnboardingDone(true);
  seedWorkspace('ws-1');
  seedWorkspace('ws-2');
  const res = (await handlers.get('settings:updateGlobal')!(null, {
    defaultChatModel: { providerId: 'prov-a', modelId: 'm' },
  })) as { defaultChatModel: { providerId: string; modelId: string } };
  expect(res.defaultChatModel).toEqual({ providerId: 'prov-a', modelId: 'm' });
  for (const wsId of ['ws-1', 'ws-2']) {
    expect(listMembers(wsId)).toHaveLength(4);
    expect(listTeams(wsId)).toHaveLength(1);
    expect(isShanhaiPresetDone(wsId)).toBe(true);
  }
});

it('无关 patch（不含 defaultChatModel）→ 不触发补位', async () => {
  markOnboardingDone(true);
  seedWorkspace('ws-1');
  await handlers.get('settings:updateGlobal')!(null, { auditQuotaMb: 200 });
  expect(listMembers('ws-1')).toEqual([]);
  expect(listTeams('ws-1')).toEqual([]);
  expect(isShanhaiPresetDone('ws-1')).toBe(false);
});

it('引导未完成（pending）→ 设置照常保存但不触发补位', async () => {
  seedWorkspace('ws-1');
  const res = (await handlers.get('settings:updateGlobal')!(null, {
    defaultChatModel: { providerId: 'prov-a', modelId: 'm' },
  })) as { defaultChatModel: { providerId: string; modelId: string } };
  expect(res.defaultChatModel).toEqual({ providerId: 'prov-a', modelId: 'm' });
  expect(listMembers('ws-1')).toEqual([]);
  expect(listTeams('ws-1')).toEqual([]);
  expect(isShanhaiPresetDone('ws-1')).toBe(false);
});

it('defaultChatModel 指向已删供应商 → 跳过不置 flag，应答形状不变', async () => {
  markOnboardingDone(true);
  seedWorkspace('ws-1');
  const res = (await handlers.get('settings:updateGlobal')!(null, {
    defaultChatModel: { providerId: 'ghost', modelId: 'm' },
  })) as { defaultChatModel: { providerId: string; modelId: string } };
  expect(res.defaultChatModel).toEqual({ providerId: 'ghost', modelId: 'm' });
  expect(listMembers('ws-1')).toEqual([]);
  expect(listTeams('ws-1')).toEqual([]);
  expect(isShanhaiPresetDone('ws-1')).toBe(false);
});
```
`seedWorkspace(id)` 照 `preset-team-bootstrap.test.ts` 裸 SQL 插 workspaces（`directory_path` 用 tmp 内路径）；`registerSettingsIpc()` 在 `beforeEach` 里调用（handlers.clear 之后）；`handlers.get('settings:updateGlobal')` 已注册，回调可 await。

- [ ] **Step 2: 跑测试确认失败**

Run：`cd electron && node scripts/test.mjs tests/settings/preset-auto-provision.test.ts`
Expected：FAIL —— 第一条成员数为 0（未接线）。

- [ ] **Step 3: 接线 settings handler**

`electron/src/main/settings/ipc.handlers.ts`：
- 新增导入 `ensureShanhaiTeamsForReadyWorkspaces`（`../agent/preset-team-bootstrap`）。
- `ipcMain.handle('settings:updateGlobal', async (_event, patch) => { ... })`：保留既有 `updateGlobalSettings(patch)` 与 `maxConcurrentTasks` 分支；其后加：
```ts
const patchHasDefaultModel =
  patch !== null && typeof patch === 'object' && 'defaultChatModel' in patch &&
  Boolean((patch as { defaultChatModel?: unknown }).defaultChatModel);
if (patchHasDefaultModel) {
  await ensureShanhaiTeamsForReadyWorkspaces('model-ready');
}
return getGlobalSettings();
```
（保持 `patch: unknown` 形状校验，不改类型签名；`ensureShanhaiTeamsForReadyWorkspaces` 永不上抛。）

- [ ] **Step 4: 跑测试确认通过**

Run：`cd electron && node scripts/test.mjs tests/settings/preset-auto-provision.test.ts`
Expected：PASS（4 条通过）。

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/settings/ipc.handlers.ts electron/tests/settings/preset-auto-provision.test.ts
git commit -m "feat: 写入默认模型后自动补齐各工作空间预置团队"
```

---

### Task 5: agent:enablePreset 接线（手动启用预置作为兜底触发）

**Files:**
- Modify: `electron/src/main/agent/ipc.handlers.ts`
- Test: `electron/tests/agent/preset-auto-provision.test.ts`（新建）

**Interfaces:**
- Consumes: Task 2 的 `ensureShanhaiTeamWhenReady(workspaceId, trigger: ShanhaiReadyTrigger)`。
- Produces: `agent:enablePreset` 在 `outcome.joinedNow && input.joinWorkspaceId` 时、启动完新成员运行时后 `await ensureShanhaiTeamWhenReady(input.joinWorkspaceId, 'preset-enabled')`；返回值形状 `{ def, member }` 不变。

- [ ] **Step 1: 写失败测试（新建 `electron/tests/agent/preset-auto-provision.test.ts`）**

mock 边界照 `availability-runtime-stubs.ts` 头注（只替进程 / OS 边界）：
```ts
vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }));
vi.mock('../../src/main/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../../src/main/agent/runtime-spawner', () => ({ spawnForAgent: vi.fn() }));
vi.mock('../../src/main/agent/router-bootstrap', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ensureRouterService: vi.fn(async () => undefined),
}));
```
用 `ipcMain.handle.mock.calls` 找 `agent:enablePreset` handler：
```ts
function handlerOf(channel: string): (...args: unknown[]) => unknown {
  const call = (ipcMain.handle as ReturnType<typeof vi.fn>).mock.calls.find(
    (c: unknown[]) => c[0] === channel,
  );
  if (!call) throw new Error(`通道未注册: ${channel}`);
  return call[1] as (...args: unknown[]) => unknown;
}
```
夹具：
- 真 DB（tmp AP_USER_DATA_DIR + `runMigrations` + `setBuiltinAgentsDir(AGENTS_DIR)` + `clearBuiltinSuggestionsForTest`）；
- 裸 SQL 种供应商 `pid`（`api_key_ref = 'provider.pid.api_key'`，与 `availability-runtime-stubs.fakeKeychain` 匹配）；
- 裸 SQL 种工作空间 `ws-enable`（`directory_path` 用 tmp 路径）；
- `setKeychainImpl(fakeKeychain)`；`armSpawnStub()`；`__clearRuntimeRegistryForTest()`；`registerAgentHandlers()`；
- `afterEach` 清注册表 / keychain / 关库 / 清 YAML / 删 tmp。
用例：
```ts
it('agent:enablePreset 新加入成员且默认模型就绪 → 补齐 4 人与山海小队', async () => {
  markOnboardingDone(true);
  updateGlobalSettings({ defaultChatModel: { providerId: 'pid', modelId: 'm' } });
  const res = (await handlerOf('agent:enablePreset')(null, {
    slug: 'general-assistant', modelProviderId: 'pid', modelName: 'm', joinWorkspaceId: 'ws-enable',
  })) as { member: { instanceId: string } };
  expect(res.member.instanceId).toBeTruthy();
  expect(listMembers('ws-enable')).toHaveLength(4);
  const teams = listTeams('ws-enable');
  expect(teams).toHaveLength(1);
  expect(teams[0]!.name).toBe('山海小队');
  expect(teams[0]!.leaderInstanceId).toBe(res.member.instanceId);
  expect(getWorkspace('ws-enable')?.defaultAgentInstanceId).toBe(res.member.instanceId);
  expect(isShanhaiPresetDone('ws-enable')).toBe(true);
});

it('agent:enablePreset 再次启用同一预设（joinedNow=false）→ 不触发补位', async () => {
  markOnboardingDone(true);
  await handlerOf('agent:enablePreset')(null, {
    slug: 'general-assistant', modelProviderId: 'pid', modelName: 'm', joinWorkspaceId: 'ws-enable',
  });
  // 第一次触发时无绑定来源（noBinding）：只有 1 名成员、无团队、flag 未置
  expect(listMembers('ws-enable')).toHaveLength(1);
  expect(listTeams('ws-enable')).toEqual([]);
  updateGlobalSettings({ defaultChatModel: { providerId: 'pid', modelId: 'm' } });
  await handlerOf('agent:enablePreset')(null, {
    slug: 'general-assistant', modelProviderId: 'pid', modelName: 'm', joinWorkspaceId: 'ws-enable',
  });
  expect(listMembers('ws-enable')).toHaveLength(1);
  expect(listTeams('ws-enable')).toEqual([]);
  expect(isShanhaiPresetDone('ws-enable')).toBe(false);
});

it('引导未完成（pending）→ 手动启用只加入该成员，不触发补位', async () => {
  updateGlobalSettings({ defaultChatModel: { providerId: 'pid', modelId: 'm' } });
  await handlerOf('agent:enablePreset')(null, {
    slug: 'general-assistant', modelProviderId: 'pid', modelName: 'm', joinWorkspaceId: 'ws-enable',
  });
  expect(listMembers('ws-enable')).toHaveLength(1);
  expect(listTeams('ws-enable')).toEqual([]);
  expect(isShanhaiPresetDone('ws-enable')).toBe(false);
});
```

- [ ] **Step 2: 跑测试确认失败**

Run：`cd electron && node scripts/test.mjs tests/agent/preset-auto-provision.test.ts`
Expected：FAIL —— 第一条成员数 1 ≠ 4 / 无团队（未接线）。

- [ ] **Step 3: 接线 agent handler**

`electron/src/main/agent/ipc.handlers.ts`：
- 新增导入：`import { ensureShanhaiTeamWhenReady } from './preset-team-bootstrap';`
- `agent:enablePreset` handler：在既有 `if (outcome.joinedNow && outcome.member && input.joinWorkspaceId) { ... startAgentRuntime ... }` 块之后、`logger.info('预设 agent 已启用', ...)` 之前加：
```ts
if (outcome.joinedNow && input.joinWorkspaceId) {
  await ensureShanhaiTeamWhenReady(input.joinWorkspaceId, 'preset-enabled');
}
```
- 返回 `{ def: outcome.def, member: outcome.member }` 不变；`joinedNow=false` 不触发。

- [ ] **Step 4: 跑测试确认通过**

Run：`cd electron && node scripts/test.mjs tests/agent/preset-auto-provision.test.ts`
Expected：PASS（3 条通过）。

- [ ] **Step 5: 提交**

```bash
git add electron/src/main/agent/ipc.handlers.ts electron/tests/agent/preset-auto-provision.test.ts
git commit -m "feat: 手动启用预设后自动补齐山海小队"
```

---

### Task 6: 文档、矩阵回填与全量门禁

**Files:**
- Modify: `docs/specs/2026-11-30-builtin-shanhai-team-design.md`（§7.2 加注）
- Modify: `docs/specs/2026-12-25-preset-team-auto-provision-design.md`（状态改「已实施」）
- Modify: `docs/plans/2026-12-25-preset-team-auto-provision.md`（计划文件随任务提交入库）
- Modify: `.omo/feature-matrices/2026-12-25-preset-team-auto-provision.md`（W5 验收回填）

- [ ] **Step 1: 更新上游 spec §7.2**

在 `docs/specs/2026-11-30-builtin-shanhai-team-design.md` §7.2 标题下或步骤列表后加一段中文加注：2026-12-25 触发面扩展（建空间 / 默认模型 / 默认 agent / 手动启用预设四个运行期入口、引导 pending 门禁、全局串行 + 单飞、`resource:changed` 广播），并链接 `docs/specs/2026-12-25-preset-team-auto-provision-design.md`。

- [ ] **Step 2: 更新设计稿状态**

把 `docs/specs/2026-12-25-preset-team-auto-provision-design.md` 的状态行改为「已实施（2026-12-25）」。

- [ ] **Step 3: 矩阵 W5 回填**

在 `.omo/feature-matrices/2026-12-25-preset-team-auto-provision.md` 为每格填证据（测试文件路径 + 用例名），存量 / builtin 只读场景至少各有一格有证据；未在真机验收的格显式标「待隔离实例验收」。

- [ ] **Step 4: 跑定向测试**

Run：
```bash
cd electron && node scripts/test.mjs tests/agent/preset-team-bootstrap.test.ts tests/workspace/preset-auto-provision.test.ts tests/settings/preset-auto-provision.test.ts tests/agent/preset-auto-provision.test.ts
```
Expected：全部 PASS。

- [ ] **Step 5: 跑既有回归锁**

Run：
```bash
cd electron && node scripts/test.mjs tests/agent/preset-team.test.ts tests/onboarding/ipc-handlers.test.ts tests/workspace/switch-notify.test.ts tests/agent/agent-availability-entries.test.ts tests/agent/runtime-reconfigure.test.ts
```
Expected：全部 PASS（若既有测试暴露新触发误判，按设计修正接线而不是放宽测试）。

- [ ] **Step 6: 跑全量门禁**

Run（两个 workspace 依次各跑一遍）：
```bash
npx pnpm@9.0.0 build
npx pnpm@9.0.0 typecheck
npx pnpm@9.0.0 lint
cd electron && node scripts/test.mjs
cd renderer && npx pnpm@9.0.0 vitest run
```
Expected：build / typecheck / lint 退 0；electron、renderer 全量测试通过（记录文件数 / 用例数；若遇仓库已知偶红按 AGENTS.md 常见陷阱判别，不为此改无关测试）。

- [ ] **Step 7: 提交**

```bash
git add docs/specs/2026-11-30-builtin-shanhai-team-design.md docs/specs/2026-12-25-preset-team-auto-provision-design.md docs/plans/2026-12-25-preset-team-auto-provision.md
git commit -m "docs: 预置团队触发面扩展规格加注与实施状态回填"
```
（`.omo` 为 gitignored，矩阵改动不入提交。）
