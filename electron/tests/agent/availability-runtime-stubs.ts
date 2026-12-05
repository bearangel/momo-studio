// electron/tests/agent/availability-runtime-stubs.ts
//
// 插件总闸用例共用的运行时边界替身（计划 2026-12-05-plugin-master-switch-agents；Task 4 起的
// 主进程用例从这里取）。与 Task 3 两个文件（agent-availability-gate / init-runtime-availability）
// 里各自内联的那份同一语义——不再复制第三份；那两个文件没有回改。
//
// 放什么：假钥匙串、假子进程、把 spawnForAgent 桩装填成「返回存活假子进程」的函数。
//
// 不放什么：vi.mock 的声明。vitest 只对测试文件自身做提升——写在辅助模块里要靠 import
// 顺序才生效。需要这些替身的测试文件里照抄下面三行（路径相对 tests/agent/），再在
// beforeEach 里 armSpawnStub() + setKeychainImpl(fakeKeychain)、afterEach 里
// __resetKeychainImplForTest() + __clearRuntimeRegistryForTest()：
//
//   vi.mock('../../src/main/logger', () => ({
//     logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
//   }));
//   vi.mock('../../src/main/agent/runtime-spawner', () => ({ spawnForAgent: vi.fn() }));
//   vi.mock('../../src/main/agent/router-bootstrap', async (importOriginal) => ({
//     ...(await importOriginal<Record<string, unknown>>()),
//     ensureRouterService: vi.fn(async () => undefined),
//   }));
//
// 保真度（momo-test-rules）：只替身进程 / OS 边界——WarmPool、AgentRunner、注册表、
// buildSpawnOpts、resolveApiKey 全是生产实现；假子进程的存活语义（connected=true /
// exitCode=null）与 tests/agent/runtime-registry.test.ts 同款。
import { vi } from 'vitest';
import type { ChildProcess } from 'node:child_process';
import type { KeychainImpl } from '../../src/main/storage/keychain';
import { spawnForAgent, type SpawnOpts } from '../../src/main/agent/runtime-spawner';

/** 假钥匙串：成员都没有 override，resolveApiKey 回落到供应商 pid 的 key（availability-fixture 种的供应商） */
export const fakeKeychain: KeychainImpl = {
  getSecret: async (key) => (key === 'provider.pid.api_key' ? 'k' : null),
  setSecret: async () => undefined,
  deleteSecret: async () => undefined,
};

/** 构造仿真存活语义的 mock child（运行中：connected=true / exitCode=null） */
export function mkSpawnChild(): ChildProcess {
  return {
    kill: vi.fn(),
    pid: 12345,
    on: vi.fn(),
    off: vi.fn(),
    send: vi.fn(),
    connected: true,
    exitCode: null,
  } as unknown as ChildProcess;
}

/**
 * 把 runtime-spawner 的桩装填成「每次调用返回一条存活的假子进程」（先清掉上一次的调用记录
 * 与实现）。测试文件没打 runtime-spawner 的桩时直接抛——那时装填的是真函数，一跑就是真 fork。
 */
export function armSpawnStub(): void {
  if (!vi.isMockFunction(spawnForAgent)) {
    throw new Error(
      "runtime-spawner 没有打桩：测试文件里先 vi.mock('../../src/main/agent/runtime-spawner', () => ({ spawnForAgent: vi.fn() }))",
    );
  }
  vi.mocked(spawnForAgent).mockReset();
  vi.mocked(spawnForAgent).mockImplementation(async (opts: SpawnOpts) => ({
    child: mkSpawnChild(),
    assignmentId: opts.assignmentId,
    spawnedAt: Date.now(),
  }));
}
