// electron/tests/setup/user-data-isolation.ts
//
// 测试用户数据目录全局缺省隔离（R2，2026-11-04）：
// 生产代码经 resolveUserDataDir()（AP_USER_DATA_DIR ?? ~/.momo-studio）解析
// logs / state.db / skills / tmp / plugins 全部落点。多数测试文件已自行注入
// temp env，但未注入的文件会把 mock 告警写进真实 ~/.momo-studio/logs/main.log
// （实证：'inst1' / 'quota check failed' 假告警混入生产日志，误导过线上排查）。
//
// 治法（与 forks-ipc-guard 同层；vitest 模块隔离默认每测试文件重建 registry，
// setupFiles 随之每文件重跑）：
//   1. 顶层缺省注入：env 未设时指向本文件级 temp 目录——??= 不覆盖测试自设值
//   2. beforeEach 重断言：兜住「同文件先行用例 afterEach delete env」的洞
//      （paths.test.ts 先例）
//   3. 路径模块回落注入口（2026-11-27 事故整改 A2）：
//      __setDefaultUserDataDirForTest(isolatedRoot)——env 真空窗口里的回落
//      本身不再是真实目录。
//
// 事故与为什么原来不够（2026-11-27 实证）：失败用例的 afterEach 关库并删掉
// env 后，残留异步（promise 续体）重新 getDb()，经 defaultUserDataDir() 落到
// 真实 ~/.momo-studio/state.db；getDb() 缓存连接，下一条用例的 beforeEach 在
// setupDb() 之后拿到的就是这个回落的库，迁移与夹具全写进了真实目录。原
// 「??= + beforeEach 钉变量」防不住：测试框架在相邻钩子之间会让出微任务
// 队列，残留续体恰好在那条缝里调用同步的 getDb()；vi.mock / 单独覆盖
// resolveUserDataDir 也防不住：paths.ts 的 8 个解析导出全部内部绑模块局部
// 函数。现在为什么够了：回落本身不再是真实目录，与钩子顺序、微任务时序
// 无关；注入值存进程级槽位，覆盖本 vitest worker 内的全部模块图——包括
// vi.resetModules() 之后动态 import 的新实例（修复环 1：模块级变量会被
// reset 重建的图重置，resource-ops-restart 等三个文件实测踩中）。
// 覆盖面边界：测试 fork / spawn 出来的真实子进程有自己的模块图，靠 env
// 继承隔离，不在本注入口覆盖面内。生产路径注入值恒无写入者，行为逐字不变。
import { beforeEach } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import { __setDefaultUserDataDirForTest } from '../../src/main/paths';

const isolatedRoot = path.join(
  os.tmpdir(),
  `momo-vitest-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
);

process.env.AP_USER_DATA_DIR ??= isolatedRoot;

// 回落注入口（整改 A2，见头注释第 3 条）：env 真空窗口的兜底。
__setDefaultUserDataDirForTest(isolatedRoot);

beforeEach(async () => {
  process.env.AP_USER_DATA_DIR ??= isolatedRoot;
  // 派发并发闸门的模块态隔离（并发上限 spec 2026-11-28）：routeDispatch 现在会
  // 向闸门准入（模块级单例、跨用例存活）。多数派发路由测试不落链终态（mock
  // runner 直接 resolve、无 task_reply），在跑条目会跨用例累积——3 条后同文件
  // 内后续派发全部排队（实证 2026-11-29：9 个既有文件 27 用例红）。闸门纯内存、
  // 清态零副作用，放全局 setup 与「每文件重跑」同层，一处覆盖全部测试文件。
  // 动态 import（Task 6 修复轮）：静态 import 会把闸门依赖链上的真实模块
  // （storage/db、logger 等）提前求值进每个测试文件的模块缓存，此后测试文件里
  // vi.mock('…/storage/db' | '…/logger' | …) 到不了闸门内部——今天无害，是埋雷。
  // 注意：今后若 vi.mock 闸门模块，工厂必须导出 __resetDispatchGateForTest，
  // 否则本 beforeEach 会在该文件每个用例前抛错。
  const { __resetDispatchGateForTest } = await import('../../src/main/agent/dispatch-concurrency-gate');
  __resetDispatchGateForTest();
});
