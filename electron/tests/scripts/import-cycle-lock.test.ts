// electron/tests/scripts/import-cycle-lock.test.ts
//
// 导入环门禁机械化（远端会话 · 步 1 整分支终审修复波 F3）。
//
// 背景：Task 9 的 Important 1——hub/session-server-ports.ts 静态导入五个重依赖进了主进程大环，
// 测试 / typecheck / lint 全绿，是控制者手工跑 electron/scripts/import-cycle-scan.mjs 才发现的。
// 入库一个仍要人记得去跑的脚本，缺口还在；自本文件起由测试把门。
//
// 规则（出处 AGENTS.md「远端会话」架构关键点 ⑧；口径 = 脚本的源码口径：静态值导入 + 值
// re-export，跳过 `import type` 与 `import()`）：
//   ① 每个环的成员集合 ⊆ 基线成员并集（成员只减不增）
//   ② 环内（两端点在同一强连通分量里）的有向边集合 ⊆ 基线边集合（新增环内边 0 条）
//   ③ 环的个数 ≤ 基线个数（4）
// 失败信息点名新增的成员 / 新增的边（相对路径 + 该条 import 的原文）并给出路。
//
// 基线：f4146315（2026-12-27）上的四个环，按本脚本 `--baseline` 的输出格式原样贴在下方
// BASELINE_CYCLES（4 个环：38 / 8 / 3 / 2——38 是大环，main 基线是 39，本分支让
// im/session-naming.ts 掉出了大环）。`--baseline` 是随本锁一起加的参数；基线经两道核对——
// 新旧脚本的通用输出逐字节相同、新脚本跑 f4146315 的源码归档也等于这份字面量。
// **重新生成基线**：`node electron/scripts/import-cycle-scan.mjs --baseline`。只有有意识地放行新的环内依赖时才更新基线，并在提交说明里
// 写明理由；默认出路是把环内新依赖抽成只依赖 storage/* 的叶子模块，或改成启动期动态 import
// 预加载（先例：hub/session-server-ports.ts 的 loadRemoteSessionChildDeps）。
// 与 `electron/dist/main` 编译产物口径不是一把尺子（那份把调用期动态 import 的编译产物也拉进
// 环），两份各记各的基线，不要互相代入。
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  parseCliArgs,
  scanImportCycles,
  type ImportCycle,
} from '../../scripts/import-cycle-scan.mjs';

const SCRIPT = path.resolve(__dirname, '../../scripts/import-cycle-scan.mjs');

/** 基线里的一个环：成员（仓库根相对路径，升序）与环内有向边（`from -> to`） */
interface BaselineCycle {
  members: string[];
  edges: string[];
}

/** 扫描结果与基线的差集（三项全空 / 不超 = 通过） */
interface CycleViolations {
  newMembers: string[];
  newEdges: string[];
  cycleCount: number;
  baselineCycleCount: number;
}

const edgeKey = (from: string, to: string): string => `${from} -> ${to}`;

/**
 * 比对纯函数（输入当前扫描出的环与基线，输出违规清单）——规则 ①②③ 的唯一实现。
 * 只看环内边（两端点都在该环成员集合里的边；扫描结果本就只收这种边，这里再按成员过滤一次，
 * 不依赖扫描器替它把关）。newEdges 每项是 `from -> to    <该条 import 的原文>`
 * （原文拿得到就带上，方便直接定位）。
 */
function diffAgainstBaseline(
  current: readonly ImportCycle[],
  baseline: readonly BaselineCycle[],
): CycleViolations {
  const baselineMembers = new Set(baseline.flatMap((cycle) => cycle.members));
  const baselineEdges = new Set(baseline.flatMap((cycle) => cycle.edges));
  const newMembers = [...new Set(current.flatMap((cycle) => cycle.members))]
    .filter((member) => !baselineMembers.has(member))
    .sort();
  const newEdges = current
    .flatMap((cycle) => {
      const memberSet = new Set(cycle.members);
      return cycle.edges
        .filter((edge) => memberSet.has(edge.from) && memberSet.has(edge.to))
        .filter((edge) => !baselineEdges.has(edgeKey(edge.from, edge.to)))
        .map((edge) =>
          edge.text === '' ? edgeKey(edge.from, edge.to) : `${edgeKey(edge.from, edge.to)}    ${edge.text}`,
        );
    })
    .sort();
  return { newMembers, newEdges, cycleCount: current.length, baselineCycleCount: baseline.length };
}

function isClean(violations: CycleViolations): boolean {
  return (
    violations.newMembers.length === 0 &&
    violations.newEdges.length === 0 &&
    violations.cycleCount <= violations.baselineCycleCount
  );
}

/** 失败信息：点名新增的成员 / 边，并说明出路 */
function describeViolations(current: readonly ImportCycle[], violations: CycleViolations): string {
  const lines = [
    `导入环门禁未通过：当前 ${violations.cycleCount} 个环（${current
      .map((cycle) => cycle.members.length)
      .join(' / ')}），基线 ${violations.baselineCycleCount} 个环（${BASELINE_CYCLES.map(
      (cycle) => cycle.members.length,
    ).join(' / ')}）。`,
  ];
  if (violations.newMembers.length > 0) {
    lines.push('新增环内成员（基线之外）：', ...violations.newMembers.map((member) => `  - ${member}`));
  }
  if (violations.newEdges.length > 0) {
    lines.push('新增环内有向边（基线之外）：', ...violations.newEdges.map((edge) => `  - ${edge}`));
  }
  if (violations.cycleCount > violations.baselineCycleCount) {
    lines.push(`环的个数超过基线：${violations.cycleCount} > ${violations.baselineCycleCount}。`);
  }
  lines.push(
    '出路：把环内新依赖抽成只依赖 storage/* 的叶子模块，或改成启动期动态 import 预加载',
    '（先例：hub/session-server-ports.ts 的 loadRemoteSessionChildDeps）；确需放行时才有意识地更新',
    '本文件的基线（node electron/scripts/import-cycle-scan.mjs --baseline），并在提交说明里写明理由。',
    '规则出处：AGENTS.md「远端会话」架构关键点 ⑧。',
  );
  return lines.join('\n');
}

// ── 基线（f4146315，2026-12-27；由 --baseline 生成，重新生成见文件头）────────────────
const BASELINE_CYCLES: BaselineCycle[] = [
  {
    members: [
      'electron/src/main/agent/builtin.ts',
      'electron/src/main/agent/crud.ts',
      'electron/src/main/agent/resource-ops-bridge.ts',
      'electron/src/main/agent/resource-ops.ts',
      'electron/src/main/agent/router-bootstrap.ts',
      'electron/src/main/agent/router-service.ts',
      'electron/src/main/agent/runtime-registry.ts',
      'electron/src/main/agent/runtime-spawner.ts',
      'electron/src/main/agent/start-chain.ts',
      'electron/src/main/agent/turn-reconstructor.ts',
      'electron/src/main/hub/delegation-ports.ts',
      'electron/src/main/hub/delegation-runner.ts',
      'electron/src/main/hub/index.ts',
      'electron/src/main/hub/mirror-applier.ts',
      'electron/src/main/hub/publish.ts',
      'electron/src/main/hub/reconnect-reconcile.ts',
      'electron/src/main/hub/remote-intervene-bridge.ts',
      'electron/src/main/hub/tracking-session.ts',
      'electron/src/main/im/context-expander.ts',
      'electron/src/main/im/session-ops.ts',
      'electron/src/main/im/session-service.ts',
      'electron/src/main/marketplace/installer.ts',
      'electron/src/main/mcp/bundle-import.ts',
      'electron/src/main/plugin/agent-sync.ts',
      'electron/src/main/plugin/hub-install.ts',
      'electron/src/main/plugin/installer.ts',
      'electron/src/main/plugin/mcp-sync.ts',
      'electron/src/main/plugin/publish-pack.ts',
      'electron/src/main/plugin/reload.ts',
      'electron/src/main/resource/builtin.ts',
      'electron/src/main/resource/catalog-adapter.ts',
      'electron/src/main/resource/custom.ts',
      'electron/src/main/resource/hub-install.ts',
      'electron/src/main/resource/hub/momo-hub.ts',
      'electron/src/main/resource/hub/ownership.ts',
      'electron/src/main/resource/library.ts',
      'electron/src/main/resource/mcp-config.ts',
      'electron/src/main/resource/plugin-dedup.ts',
    ],
    edges: [
      'electron/src/main/agent/builtin.ts -> electron/src/main/agent/crud.ts',
      'electron/src/main/agent/crud.ts -> electron/src/main/agent/runtime-registry.ts',
      'electron/src/main/agent/resource-ops-bridge.ts -> electron/src/main/agent/resource-ops.ts',
      'electron/src/main/agent/resource-ops-bridge.ts -> electron/src/main/im/session-service.ts',
      'electron/src/main/agent/resource-ops.ts -> electron/src/main/agent/crud.ts',
      'electron/src/main/agent/resource-ops.ts -> electron/src/main/resource/library.ts',
      'electron/src/main/agent/resource-ops.ts -> electron/src/main/resource/mcp-config.ts',
      'electron/src/main/agent/router-bootstrap.ts -> electron/src/main/agent/router-service.ts',
      'electron/src/main/agent/router-bootstrap.ts -> electron/src/main/agent/start-chain.ts',
      'electron/src/main/agent/router-bootstrap.ts -> electron/src/main/im/session-service.ts',
      'electron/src/main/agent/router-service.ts -> electron/src/main/agent/turn-reconstructor.ts',
      'electron/src/main/agent/router-service.ts -> electron/src/main/im/context-expander.ts',
      'electron/src/main/agent/runtime-registry.ts -> electron/src/main/agent/resource-ops-bridge.ts',
      'electron/src/main/agent/runtime-registry.ts -> electron/src/main/agent/router-service.ts',
      'electron/src/main/agent/runtime-registry.ts -> electron/src/main/agent/runtime-spawner.ts',
      'electron/src/main/agent/runtime-spawner.ts -> electron/src/main/agent/resource-ops-bridge.ts',
      'electron/src/main/agent/start-chain.ts -> electron/src/main/agent/runtime-registry.ts',
      'electron/src/main/agent/turn-reconstructor.ts -> electron/src/main/im/context-expander.ts',
      'electron/src/main/hub/delegation-ports.ts -> electron/src/main/agent/router-bootstrap.ts',
      'electron/src/main/hub/delegation-ports.ts -> electron/src/main/hub/remote-intervene-bridge.ts',
      'electron/src/main/hub/delegation-ports.ts -> electron/src/main/im/session-ops.ts',
      'electron/src/main/hub/delegation-ports.ts -> electron/src/main/im/session-service.ts',
      'electron/src/main/hub/delegation-runner.ts -> electron/src/main/agent/runtime-registry.ts',
      'electron/src/main/hub/index.ts -> electron/src/main/agent/runtime-registry.ts',
      'electron/src/main/hub/index.ts -> electron/src/main/hub/delegation-ports.ts',
      'electron/src/main/hub/index.ts -> electron/src/main/hub/delegation-runner.ts',
      'electron/src/main/hub/index.ts -> electron/src/main/hub/mirror-applier.ts',
      'electron/src/main/hub/index.ts -> electron/src/main/hub/reconnect-reconcile.ts',
      'electron/src/main/hub/index.ts -> electron/src/main/hub/remote-intervene-bridge.ts',
      'electron/src/main/hub/index.ts -> electron/src/main/hub/tracking-session.ts',
      'electron/src/main/hub/index.ts -> electron/src/main/marketplace/installer.ts',
      'electron/src/main/hub/index.ts -> electron/src/main/resource/hub/momo-hub.ts',
      'electron/src/main/hub/mirror-applier.ts -> electron/src/main/agent/builtin.ts',
      'electron/src/main/hub/mirror-applier.ts -> electron/src/main/agent/crud.ts',
      'electron/src/main/hub/mirror-applier.ts -> electron/src/main/hub/publish.ts',
      'electron/src/main/hub/mirror-applier.ts -> electron/src/main/marketplace/installer.ts',
      'electron/src/main/hub/mirror-applier.ts -> electron/src/main/plugin/installer.ts',
      'electron/src/main/hub/mirror-applier.ts -> electron/src/main/plugin/reload.ts',
      'electron/src/main/hub/mirror-applier.ts -> electron/src/main/resource/hub-install.ts',
      'electron/src/main/hub/publish.ts -> electron/src/main/hub/index.ts',
      'electron/src/main/hub/publish.ts -> electron/src/main/plugin/installer.ts',
      'electron/src/main/hub/publish.ts -> electron/src/main/plugin/publish-pack.ts',
      'electron/src/main/hub/reconnect-reconcile.ts -> electron/src/main/hub/remote-intervene-bridge.ts',
      'electron/src/main/hub/remote-intervene-bridge.ts -> electron/src/main/agent/router-bootstrap.ts',
      'electron/src/main/hub/remote-intervene-bridge.ts -> electron/src/main/im/session-ops.ts',
      'electron/src/main/hub/tracking-session.ts -> electron/src/main/hub/remote-intervene-bridge.ts',
      'electron/src/main/hub/tracking-session.ts -> electron/src/main/im/session-ops.ts',
      'electron/src/main/hub/tracking-session.ts -> electron/src/main/im/session-service.ts',
      'electron/src/main/im/context-expander.ts -> electron/src/main/agent/crud.ts',
      'electron/src/main/im/session-ops.ts -> electron/src/main/agent/router-service.ts',
      'electron/src/main/im/session-service.ts -> electron/src/main/agent/runtime-registry.ts',
      'electron/src/main/im/session-service.ts -> electron/src/main/im/session-ops.ts',
      'electron/src/main/marketplace/installer.ts -> electron/src/main/agent/crud.ts',
      'electron/src/main/mcp/bundle-import.ts -> electron/src/main/agent/crud.ts',
      'electron/src/main/plugin/agent-sync.ts -> electron/src/main/agent/crud.ts',
      'electron/src/main/plugin/hub-install.ts -> electron/src/main/marketplace/installer.ts',
      'electron/src/main/plugin/hub-install.ts -> electron/src/main/plugin/installer.ts',
      'electron/src/main/plugin/installer.ts -> electron/src/main/marketplace/installer.ts',
      'electron/src/main/plugin/installer.ts -> electron/src/main/plugin/agent-sync.ts',
      'electron/src/main/plugin/installer.ts -> electron/src/main/plugin/mcp-sync.ts',
      'electron/src/main/plugin/installer.ts -> electron/src/main/plugin/reload.ts',
      'electron/src/main/plugin/installer.ts -> electron/src/main/resource/hub/momo-hub.ts',
      'electron/src/main/plugin/mcp-sync.ts -> electron/src/main/agent/crud.ts',
      'electron/src/main/plugin/publish-pack.ts -> electron/src/main/plugin/installer.ts',
      'electron/src/main/plugin/reload.ts -> electron/src/main/agent/crud.ts',
      'electron/src/main/plugin/reload.ts -> electron/src/main/agent/runtime-registry.ts',
      'electron/src/main/plugin/reload.ts -> electron/src/main/im/session-service.ts',
      'electron/src/main/plugin/reload.ts -> electron/src/main/plugin/agent-sync.ts',
      'electron/src/main/plugin/reload.ts -> electron/src/main/plugin/mcp-sync.ts',
      'electron/src/main/resource/builtin.ts -> electron/src/main/resource/catalog-adapter.ts',
      'electron/src/main/resource/catalog-adapter.ts -> electron/src/main/agent/crud.ts',
      'electron/src/main/resource/catalog-adapter.ts -> electron/src/main/marketplace/installer.ts',
      'electron/src/main/resource/custom.ts -> electron/src/main/agent/crud.ts',
      'electron/src/main/resource/hub-install.ts -> electron/src/main/agent/crud.ts',
      'electron/src/main/resource/hub-install.ts -> electron/src/main/marketplace/installer.ts',
      'electron/src/main/resource/hub-install.ts -> electron/src/main/plugin/hub-install.ts',
      'electron/src/main/resource/hub-install.ts -> electron/src/main/plugin/installer.ts',
      'electron/src/main/resource/hub-install.ts -> electron/src/main/resource/catalog-adapter.ts',
      'electron/src/main/resource/hub-install.ts -> electron/src/main/resource/hub/momo-hub.ts',
      'electron/src/main/resource/hub-install.ts -> electron/src/main/resource/hub/ownership.ts',
      'electron/src/main/resource/hub/momo-hub.ts -> electron/src/main/hub/index.ts',
      'electron/src/main/resource/hub/momo-hub.ts -> electron/src/main/marketplace/installer.ts',
      'electron/src/main/resource/hub/momo-hub.ts -> electron/src/main/resource/catalog-adapter.ts',
      'electron/src/main/resource/hub/ownership.ts -> electron/src/main/marketplace/installer.ts',
      'electron/src/main/resource/hub/ownership.ts -> electron/src/main/resource/hub-install.ts',
      'electron/src/main/resource/hub/ownership.ts -> electron/src/main/resource/hub/momo-hub.ts',
      'electron/src/main/resource/library.ts -> electron/src/main/resource/builtin.ts',
      'electron/src/main/resource/library.ts -> electron/src/main/resource/custom.ts',
      'electron/src/main/resource/library.ts -> electron/src/main/resource/hub-install.ts',
      'electron/src/main/resource/library.ts -> electron/src/main/resource/hub/ownership.ts',
      'electron/src/main/resource/library.ts -> electron/src/main/resource/plugin-dedup.ts',
      'electron/src/main/resource/mcp-config.ts -> electron/src/main/agent/crud.ts',
      'electron/src/main/resource/mcp-config.ts -> electron/src/main/resource/hub-install.ts',
      'electron/src/main/resource/plugin-dedup.ts -> electron/src/main/agent/crud.ts',
      'electron/src/main/resource/plugin-dedup.ts -> electron/src/main/im/session-service.ts',
      'electron/src/main/resource/plugin-dedup.ts -> electron/src/main/mcp/bundle-import.ts',
    ],
  },
  {
    members: [
      'electron/src/main/mcp/host-manager.ts',
      'electron/src/main/mcp/template-expand.ts',
      'electron/src/main/oauth/mcp-registration.ts',
      'electron/src/main/oauth/mcp-settings.ts',
      'electron/src/main/oauth/service.ts',
      'electron/src/main/plugin/assembly.ts',
      'electron/src/main/plugin/oauth-ctx.ts',
      'electron/src/main/plugin/service-manager.ts',
    ],
    edges: [
      'electron/src/main/mcp/host-manager.ts -> electron/src/main/mcp/template-expand.ts',
      'electron/src/main/mcp/template-expand.ts -> electron/src/main/plugin/assembly.ts',
      'electron/src/main/oauth/mcp-registration.ts -> electron/src/main/oauth/mcp-settings.ts',
      'electron/src/main/oauth/mcp-settings.ts -> electron/src/main/mcp/host-manager.ts',
      'electron/src/main/oauth/service.ts -> electron/src/main/mcp/host-manager.ts',
      'electron/src/main/oauth/service.ts -> electron/src/main/oauth/mcp-registration.ts',
      'electron/src/main/plugin/assembly.ts -> electron/src/main/plugin/service-manager.ts',
      'electron/src/main/plugin/oauth-ctx.ts -> electron/src/main/oauth/service.ts',
      'electron/src/main/plugin/service-manager.ts -> electron/src/main/plugin/oauth-ctx.ts',
    ],
  },
  {
    members: [
      'electron/src/main/files/file-io/index.ts',
      'electron/src/main/files/file-io/main-bridge.ts',
      'electron/src/main/files/index/file-index-manager.ts',
    ],
    edges: [
      'electron/src/main/files/file-io/index.ts -> electron/src/main/files/index/file-index-manager.ts',
      'electron/src/main/files/file-io/main-bridge.ts -> electron/src/main/files/file-io/index.ts',
      'electron/src/main/files/index/file-index-manager.ts -> electron/src/main/files/file-io/index.ts',
      'electron/src/main/files/index/file-index-manager.ts -> electron/src/main/files/file-io/main-bridge.ts',
    ],
  },
  {
    members: [
      'electron/src/main/journal/quota.ts',
      'electron/src/main/journal/recorder.ts',
    ],
    edges: [
      'electron/src/main/journal/quota.ts -> electron/src/main/journal/recorder.ts',
      'electron/src/main/journal/recorder.ts -> electron/src/main/journal/quota.ts',
    ],
  },
];

describe('导入环门禁（真实源码）', () => {
  it('electron/src/main 的静态导入环：成员只减不增、新增环内边 0 条、环数 ≤ 基线（4）', () => {
    const result = scanImportCycles();
    const violations = diffAgainstBaseline(result.cycles, BASELINE_CYCLES);
    expect(isClean(violations), describeViolations(result.cycles, violations)).toBe(true);
    // 自证扫描面：脚本看到的源码文件数与环数都不是空跑（空对空的「通过」不算通过）
    expect(result.fileCount).toBeGreaterThan(400);
    expect(result.cycles.length).toBeGreaterThan(0);
  });
});

// ── 比对纯函数的合成数据单测 ─────────────────────────────────────────────────────
const cycle = (members: string[], edges: Array<[string, string]>): ImportCycle => ({
  members,
  edges: edges.map(([from, to]) => ({ from, to, spec: '', text: '' })),
});
const base = (members: string[], edges: Array<[string, string]>): BaselineCycle => ({
  members,
  edges: edges.map(([from, to]) => edgeKey(from, to)),
});

describe('diffAgainstBaseline（合成数据）', () => {
  it('新增成员 → 红：基线之外的成员被点名', () => {
    const v = diffAgainstBaseline(
      [cycle(['a.ts', 'b.ts', 'c.ts'], [['a.ts', 'b.ts'], ['b.ts', 'a.ts'], ['c.ts', 'a.ts'], ['b.ts', 'c.ts']])],
      [base(['a.ts', 'b.ts'], [['a.ts', 'b.ts'], ['b.ts', 'a.ts']])],
    );
    expect(v.newMembers).toEqual(['c.ts']);
    expect(v.newEdges).toEqual(['b.ts -> c.ts', 'c.ts -> a.ts']);
    expect(isClean(v)).toBe(false);
  });

  it('新增环内边（成员不变、加一条弦）→ 红：边被点名、带上该条 import 的原文', () => {
    const withText: ImportCycle = {
      members: ['a.ts', 'b.ts', 'c.ts'],
      edges: [
        { from: 'a.ts', to: 'b.ts', spec: './b', text: "import { b } from './b'" },
        { from: 'b.ts', to: 'c.ts', spec: './c', text: "import { c } from './c'" },
        { from: 'c.ts', to: 'a.ts', spec: './a', text: "import { a } from './a'" },
        { from: 'a.ts', to: 'c.ts', spec: './c', text: "import { c } from './c'" },
      ],
    };
    const v = diffAgainstBaseline(
      [withText],
      [base(['a.ts', 'b.ts', 'c.ts'], [['a.ts', 'b.ts'], ['b.ts', 'c.ts'], ['c.ts', 'a.ts']])],
    );
    expect(v.newMembers).toEqual([]);
    expect(v.newEdges).toEqual(["a.ts -> c.ts    import { c } from './c'"]);
    expect(isClean(v)).toBe(false);
  });

  it('两端点不在同一环里的边不算（比对只看环内边）→ 不点名', () => {
    // 环 {a, b} 的 a 另有一步依赖 x（x 不在任何环里）——扫描结果本就不收这种边；比对函数
    // 自己再按成员集合过滤一次，不依赖扫描器替它把关
    const withOutsideEdge: ImportCycle = {
      members: ['a.ts', 'b.ts'],
      edges: [
        { from: 'a.ts', to: 'b.ts', spec: './b', text: "import { b } from './b'" },
        { from: 'b.ts', to: 'a.ts', spec: './a', text: "import { a } from './a'" },
        { from: 'a.ts', to: 'x.ts', spec: './x', text: "import { x } from './x'" },
      ],
    };
    const v = diffAgainstBaseline(
      [withOutsideEdge],
      [base(['a.ts', 'b.ts'], [['a.ts', 'b.ts'], ['b.ts', 'a.ts']])],
    );
    expect(v.newEdges).toEqual([]);
    expect(isClean(v)).toBe(true);
  });

  it('删成员 → 绿', () => {
    const v = diffAgainstBaseline(
      [cycle(['a.ts', 'b.ts'], [['a.ts', 'b.ts'], ['b.ts', 'a.ts']])],
      [base(['a.ts', 'b.ts', 'c.ts'], [['a.ts', 'b.ts'], ['b.ts', 'a.ts'], ['b.ts', 'c.ts'], ['c.ts', 'b.ts']])],
    );
    expect(v.newMembers).toEqual([]);
    expect(v.newEdges).toEqual([]);
    expect(isClean(v)).toBe(true);
  });

  it('删边 → 绿', () => {
    const v = diffAgainstBaseline(
      [cycle(['a.ts', 'b.ts', 'c.ts'], [['a.ts', 'b.ts'], ['b.ts', 'c.ts'], ['c.ts', 'a.ts']])],
      [base(['a.ts', 'b.ts', 'c.ts'], [['a.ts', 'b.ts'], ['b.ts', 'c.ts'], ['c.ts', 'a.ts'], ['b.ts', 'a.ts']])],
    );
    expect(v.newEdges).toEqual([]);
    expect(isClean(v)).toBe(true);
  });

  it('两个环并成一个、并集与边集都不超出基线 → 绿（比对只看成员并集、环内边与环数，不要求逐环对应）', () => {
    // 合成数据：真实的合并必然带来新的环内边（两个原本不强的连通分量要连成环，至少加一条
    // 成员间的边），那种情形由上面的「新增环内边 → 红」覆盖；这里钉的是比对逻辑本身没有
    // 「每个基线环必须原样还在」这类过严的隐含规则
    const v = diffAgainstBaseline(
      [cycle(['a.ts', 'b.ts', 'c.ts', 'd.ts'], [['a.ts', 'b.ts'], ['b.ts', 'a.ts'], ['c.ts', 'd.ts'], ['d.ts', 'c.ts']])],
      [
        base(['a.ts', 'b.ts'], [['a.ts', 'b.ts'], ['b.ts', 'a.ts']]),
        base(['c.ts', 'd.ts'], [['c.ts', 'd.ts'], ['d.ts', 'c.ts']]),
      ],
    );
    expect(v.newMembers).toEqual([]);
    expect(v.newEdges).toEqual([]);
    expect(v.cycleCount).toBe(1);
    expect(v.baselineCycleCount).toBe(2);
    expect(isClean(v)).toBe(true);
  });

  it('环数超过基线 → 红（成员与边都不超出，只栽在个数上）', () => {
    const v = diffAgainstBaseline(
      [
        cycle(['a.ts', 'b.ts'], [['a.ts', 'b.ts'], ['b.ts', 'a.ts']]),
        cycle(['c.ts', 'd.ts'], [['c.ts', 'd.ts'], ['d.ts', 'c.ts']]),
      ],
      [
        base(
          ['a.ts', 'b.ts', 'c.ts', 'd.ts'],
          [
            ['a.ts', 'b.ts'],
            ['b.ts', 'a.ts'],
            ['b.ts', 'c.ts'],
            ['c.ts', 'b.ts'],
            ['c.ts', 'd.ts'],
            ['d.ts', 'c.ts'],
            ['d.ts', 'a.ts'],
            ['a.ts', 'd.ts'],
          ],
        ),
      ],
    );
    expect(v.newMembers).toEqual([]);
    expect(v.newEdges).toEqual([]);
    expect(v.cycleCount).toBe(2);
    expect(v.baselineCycleCount).toBe(1);
    expect(isClean(v)).toBe(false);
  });

  it('失败信息点名新增的成员与边（带 import 原文）并说明出路', () => {
    const current: ImportCycle[] = [
      {
        members: ['a.ts', 'b.ts', 'z.ts'],
        edges: [
          { from: 'a.ts', to: 'b.ts', spec: './b', text: "import { b } from './b'" },
          { from: 'b.ts', to: 'a.ts', spec: './a', text: "import { a } from './a'" },
          { from: 'z.ts', to: 'a.ts', spec: './a', text: "import { a } from './a';" },
          { from: 'b.ts', to: 'z.ts', spec: './z', text: "import { z } from './z';" },
        ],
      },
    ];
    const message = describeViolations(current, diffAgainstBaseline(current, BASELINE_CYCLES));
    expect(message).toContain('z.ts');
    expect(message).toContain("z.ts -> a.ts    import { a } from './a';");
    expect(message).toContain('loadRemoteSessionChildDeps');
    expect(message).toContain('AGENTS.md');
  });
});

// ── CLI：--watch 参数解析（终审 Minor：--watch 后面紧跟另一个 --xxx 时被当成关注路径）──
function runCli(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: 'utf8',
    // 子进程挂住时不要连带卡死 worker（vitest 的用例计时器打不进这段同步等待）
    timeout: 30_000,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

describe('parseCliArgs', () => {
  it('无参数 → 不关注、非基线输出', () => {
    expect(parseCliArgs([])).toEqual({ ok: true, watch: null, baseline: false });
  });

  it('--watch a,b → 关注清单（逐项去空白，空项剔除）', () => {
    expect(parseCliArgs(['--watch', ' a.ts , b.ts,, '])).toEqual({ ok: true, watch: ['a.ts', 'b.ts'], baseline: false });
  });

  it('--baseline → 打印基线字面量', () => {
    expect(parseCliArgs(['--baseline'])).toEqual({ ok: true, watch: null, baseline: true });
  });

  it('--watch 在末位（后面没有清单值）→ 用法错误、退出码 2', () => {
    const r = parseCliArgs(['--watch']);
    expect(r.ok).toBe(false);
    expect(r).toMatchObject({ ok: false, code: 2 });
    expect(r.ok ? '' : r.message).toContain('末位无参数');
  });

  it('--watch 后面紧跟另一个选项 → 用法错误、退出码 2（不再当成关注路径空跑退 0）', () => {
    const r = parseCliArgs(['--watch', '--foo']);
    expect(r.ok).toBe(false);
    expect(r).toMatchObject({ ok: false, code: 2 });
    expect(r.ok ? '' : r.message).toContain('--foo');
  });

  it('--watch 的清单全是分隔符 / 空白 → 用法错误、退出码 2', () => {
    for (const raw of [' , , ', '   ']) {
      const r = parseCliArgs(['--watch', raw]);
      expect(r, JSON.stringify(raw)).toMatchObject({ ok: false, code: 2 });
    }
  });
});

describe('import-cycle-scan.mjs CLI', () => {
  it('--watch --foo → 退出码 2、stderr 给用法（此前 --foo 被当成关注路径、退 0）', () => {
    const r = runCli(['--watch', '--foo']);
    expect(r.status, r.stdout + r.stderr).toBe(2);
    expect(r.stderr).toContain('用法: node electron/scripts/import-cycle-scan.mjs');
    expect(r.stderr).toContain('--foo');
    expect(r.stdout).not.toContain('--foo: not in any cycle');
  });

  it('--watch 在末位 → 退出码 2、stderr 给用法', () => {
    const r = runCli(['--watch']);
    expect(r.status, r.stdout + r.stderr).toBe(2);
    expect(r.stderr).toContain('末位无参数');
  });

  it('--watch <不在环里的路径> → 退出码 0；--watch <环内路径> → 退出码 1 并点名（正向对照）', () => {
    const out = runCli(['--watch', 'electron/src/main/hub/session-wire.ts']);
    expect(out.status, out.stdout + out.stderr).toBe(0);
    expect(out.stdout).toContain('electron/src/main/hub/session-wire.ts: not in any cycle');
    const inCycle = runCli(['--watch', 'electron/src/main/hub/index.ts']);
    expect(inCycle.status, inCycle.stdout + inCycle.stderr).toBe(1);
    expect(inCycle.stdout).toContain('electron/src/main/hub/index.ts: IN CYCLE');
  });
});
