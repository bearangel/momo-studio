// electron/tests/setup/user-data-isolation.test.ts
//
// 回归锁：AP_USER_DATA_DIR 真空窗口的回落不得是真实用户目录（2026-11-27 事故）。
//
// 事故机制：失败用例的 afterEach 关库并删掉 env 后，残留异步（promise 续体 /
// 宏任务）重新 getDb()，经 defaultUserDataDir() 落到真实 ~/.momo-studio/state.db；
// getDb() 缓存连接，下一条用例拿到的是这个回落的库。整改（setup/user-data-isolation.ts
// 第 3 条）：__setDefaultUserDataDirForTest(isolatedRoot) 让回落本身不再是真实目录。
// 本文件五个子项分别锁：显式变量行为不变 (i)、8 个解析导出全覆盖 (ii)、事故
// 形态复刻 (iii)、真实开库路径 (iv)、vi.resetModules() 后的新模块图 (v)。
// 只断言路径，不真跑迁移（(iv) 开库前先校验落点，开过立即 closeDb）。
import { describe, it, expect, vi } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import * as pathsMod from '../../src/main/paths';
import { getDb, closeDb } from '../../src/main/storage/db';

/** 真实用户目录（整改要挡住的落点） */
const REAL_USER_DIR = path.join(os.homedir(), '.momo-studio');

/** p 是否位于 dir 之下（严格子路径——排除相等与兄弟目录） */
function under(dir: string, p: string): boolean {
  const rel = path.relative(dir, p);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/** realpath 归一（符号链接面——不存在时原样返回） */
function realpathOf(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

/** 一次性临时目录（显式变量用例的自设值——隔离根之外的对照面） */
function freshTmpDir(tag: string): string {
  return path.join(os.tmpdir(), `ap-iso-${tag}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
}

describe('user-data-isolation 回归锁：env 真空窗口的回落（2026-11-27 事故）', () => {
  it('(i) 设了变量 → 解析结果仍是变量所指目录（行为不变）', () => {
    const dir = freshTmpDir('explicit');
    process.env.AP_USER_DATA_DIR = dir;
    try {
      expect(pathsMod.resolveUserDataDir()).toBe(dir);
      expect(pathsMod.resolveDbPath()).toBe(path.join(dir, 'state.db'));
      expect(fs.existsSync(dir)).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      delete process.env.AP_USER_DATA_DIR;
    }
  });

  it('(ii) 删掉变量 → paths 模块全部导出函数的解析结果都在 os.tmpdir() 之下、不在真实目录之下', () => {
    delete process.env.AP_USER_DATA_DIR;
    // Object.keys 遍历全部导出——以后新增导出自动纳入（函数形状统一为
    // (...args: string[]) => string，多传实参对无参函数无害）。`__` 前缀是
    // 测试注入口（__setDefaultUserDataDirForTest）——它是写入模块态的钩子
    // 不是解析函数，调用会污染注入值，必须排除
    const fns = Object.entries(pathsMod).filter(
      ([name, v]) => typeof v === 'function' && !name.startsWith('__'),
    );
    expect(fns.length).toBeGreaterThanOrEqual(8);
    for (const [name, fn] of fns) {
      const resolved = (fn as (...args: string[]) => string)('plug-id', '1.0.0');
      expect(under(os.tmpdir(), resolved), `${name} → ${resolved} 应在 os.tmpdir() 之下`).toBe(true);
      expect(under(REAL_USER_DIR, resolved), `${name} → ${resolved} 不得在真实用户目录之下`).toBe(false);
    }
  });

  it('(iii) 事故形态复刻：afterEach 删变量后落地的微任务 / 宏任务续体都落隔离根', async () => {
    const captured: string[] = [];
    // 「用例 A 体内」：变量在位时留下两种残留（与事故夹具同构——
    // 微任务续体 + setTimeout 宏任务，各自调 resolveDbPath() 记录落点；
    // 定时器给足 10ms——setImmediate 的 check 阶段可能连续多轮都跑在
    // 1ms 计时器到期之前，setTimeout(0) 会被 3 拍让步全部跳过）
    process.env.AP_USER_DATA_DIR = freshTmpDir('case-a');
    Promise.resolve().then(() => {
      captured.push(pathsMod.resolveDbPath());
    });
    const timer = setTimeout(() => {
      captured.push(pathsMod.resolveDbPath());
    }, 10);
    // 「用例 A 的 afterEach」：先于残留落地删变量（事故窗口开启）
    delete process.env.AP_USER_DATA_DIR;
    // 残留落地：真实事件循环等足宏任务（微任务先、宏任务后）
    await new Promise<void>((resolve) => setTimeout(resolve, 30));
    clearTimeout(timer);
    // 两种残留都已落地（否则是本测试自身时序写错，先红在这里）
    expect(captured).toHaveLength(2);
    for (const resolved of captured) {
      expect(under(os.tmpdir(), resolved), `残留续体落点 ${resolved} 应在 os.tmpdir() 之下`).toBe(true);
      expect(under(REAL_USER_DIR, resolved), `残留续体落点 ${resolved} 不得在真实用户目录之下`).toBe(false);
    }
  });

  it('(iv) 真实路径：删变量后 getDb() 打开的库在 os.tmpdir() 之下（开过即关）', () => {
    delete process.env.AP_USER_DATA_DIR;
    // 开库前先校验落点（评审 Minor 修复环 1）：锁变红时不得自己去开回落的
    // 库——裸跑 pnpm test 时那就是用户的真实库与日志。红保持，但不碰库。
    const expectedDbPath = pathsMod.resolveDbPath();
    expect(under(os.tmpdir(), expectedDbPath), `resolveDbPath()=${expectedDbPath} 应在 os.tmpdir() 之下（开库前校验——不满足就不开库）`).toBe(true);
    try {
      // PRAGMA database_list 读的是 SQLite 实际打开的文件（探针同款读取面）。
      // macOS 下 /var/folders 是 /private/var/folders 的符号链接，SQLite 打开
      // 文件后可能返回 realpath 化路径——比较前两边都归一到真实路径
      const rows = getDb().prepare('PRAGMA database_list').all() as Array<{ file: string }>;
      const file = rows.map((r) => r.file).find((f) => f !== '') ?? '';
      expect(file).not.toBe('');
      const tmpReal = realpathOf(os.tmpdir());
      const fileReal = realpathOf(file);
      expect(under(tmpReal, fileReal), `getDb() 打开的库 ${file} 应在 os.tmpdir() 之下`).toBe(true);
      expect(under(REAL_USER_DIR, fileReal), `getDb() 打开的库 ${file} 不得在真实用户目录之下`).toBe(false);
    } finally {
      closeDb();
    }
  });

  it('(v) vi.resetModules() 之后的新 paths 实例仍落 os.tmpdir() 之下', async () => {
    // 评审 Important 修复环 1：注入值曾存模块级变量——reset 后动态 import 的
    // 全新 paths 实例里它是 undefined，回落是 <HOME>/.momo-studio（原样跑并不
    // 落库，落库只出现在构造了续体的金丝雀里——13-A 复审实测；
    // resource-ops-restart / preload-hub-channel-contract / single-instance
    // 三个测试文件涉及该场景）。改进程级槽位后此锁转绿。
    // 放在文件末尾：resetModules 会影响其后导入的模块，不影响前四条用例。
    delete process.env.AP_USER_DATA_DIR;
    vi.resetModules();
    const fresh = await import('../../src/main/paths');
    // L28 加固：动态 import 拿到的必须是 reset 后的新模块图（≠ 顶部导入的
    // 同一实例）。若将来 vitest 让 resetModules 不再清缓存——动态 import 仍
    // 复用模块缓存、恒返回顶部实例——下面的落点断言会因「顶部实例本就正确」
    // 而悄悄恒绿，先锁实例身份
    expect(fresh).not.toBe(pathsMod);
    expect(under(os.tmpdir(), fresh.resolveDbPath()), `reset 后新实例的 resolveDbPath()=${fresh.resolveDbPath()} 应在 os.tmpdir() 之下`).toBe(true);
  });
});
