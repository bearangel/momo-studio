// electron/tests/sandbox/proc-ledger.test.ts
//
// Windows 进程台账（sandbox/proc-ledger.ts）行为锁——设计
// docs/specs/2026-12-11-windows-process-ownership-design.md §5.3（台账落 kv_store，键 proc_ledger；
// 损坏或缺失按空处理并 warn），计划任务 3。
//
// 覆盖面：
//   - 库未初始化（没有 kv_store 表）读台账得到空、不抛；保存后读回一致；坏 JSON 按空处理
//   - 补充：从未写过不告警、旧格式向前兼容、顶层结构不对 / 版本号不是 1、非法条目跳过、
//     覆盖写、库未初始化时保存只告警不抛、告警不带台账原文
//
// 位置约定：第一个 describe 是任务书原文（逐字）；其后标「补充」的是任务书之外加的边界 / 错误路径用例
// （研发红线：错误路径与空输入必须有专项用例）。
//
// Mock 纪律（momo-test-rules）：只打桩日志出口（../logger）——台账的每一条降级路径都靠 logger.warn 留痕，
// 打桩既为了断言「告警过」，也为了不让 electron-log 的 warn 行打进测试输出。数据库走真实的
// better-sqlite3 与真实的 kv_store，落点由 tests/setup/user-data-isolation.ts 隔离在临时目录里，
// 不碰用户真实库。
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runMigrations, getDb, closeDb } from '../../src/main/storage/db';
import { loadProcLedger, saveProcLedger, PROC_LEDGER_KEY } from '../../src/main/sandbox/proc-ledger';

const { loggerWarn } = vi.hoisted(() => ({ loggerWarn: vi.fn() }));
// vi.mock 会被提升到所有 import 之前：storage/db 与 proc-ledger 拿到的都是这一份 logger
vi.mock('../../src/main/logger', () => ({ logger: { info: vi.fn(), warn: loggerWarn } }));

// 每条用例分配独立临时 AP_USER_DATA_DIR，避免任务书 describe 内只 closeDb() 时后续用例复用到同一张 state.db
let caseDir: string | null = null;
let prevUserDataDir: string | undefined;

beforeEach(() => {
  prevUserDataDir = process.env.AP_USER_DATA_DIR;
  caseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-proc-ledger-'));
  process.env.AP_USER_DATA_DIR = caseDir;
});

afterEach(() => {
  closeDb();
  if (prevUserDataDir === undefined) delete process.env.AP_USER_DATA_DIR;
  else process.env.AP_USER_DATA_DIR = prevUserDataDir;
  if (caseDir !== null) {
    fs.rmSync(caseDir, { recursive: true, force: true });
    caseDir = null;
  }
});

describe('proc-ledger（kv_store）', () => {
  afterEach(() => closeDb());

  it('库未初始化（没有 kv_store 表）读台账得到空，不抛', () => {
    expect(loadProcLedger()).toEqual({ version: 1, roots: [], observed: [] });
  });
  it('保存后读回一致', () => {
    runMigrations();
    const l = { version: 1 as const, roots: [{ pid: 42, spawnCalledAt: 990, spawnedAt: 1000, exitedAt: 1500, lastSeenAt: null, streamSessionId: 's', kept: false }], observed: [] };
    saveProcLedger(l);
    expect(loadProcLedger()).toEqual(l);
  });
  it('坏 JSON 按空处理', () => {
    runMigrations();
    getDb().prepare("INSERT INTO kv_store (key, value, updated_at) VALUES (?, ?, datetime('now'))").run(PROC_LEDGER_KEY, '{oops');
    expect(loadProcLedger()).toEqual({ version: 1, roots: [], observed: [] });
  });
});

// ───────────────────────── 以下为任务书之外的补充用例 ─────────────────────────

const EMPTY = { version: 1 as const, roots: [], observed: [] };

/** 绕过 saveProcLedger 直写台账原文（构造坏 JSON、旧格式、结构不对的值） */
function writeRaw(value: string): void {
  getDb()
    .prepare(
      `INSERT INTO kv_store (key, value, updated_at) VALUES (?, ?, datetime('now'))
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    )
    .run(PROC_LEDGER_KEY, value);
}

/** 读出台账行的原文（断言写进去的确实是 JSON） */
function readRaw(): string | undefined {
  const row = getDb().prepare('SELECT value FROM kv_store WHERE key = ?').get(PROC_LEDGER_KEY) as
    | { value: string }
    | undefined;
  return row?.value;
}

const OBSERVED = { pid: 500, ppid: 100, startMs: 1200, name: 'cmd.exe', rootPid: 100, rootSpawnedAt: 1000, lastSeenAt: 9000 };
const ROOT = { pid: 100, spawnCalledAt: 990, spawnedAt: 1000, exitedAt: 1500, lastSeenAt: null, streamSessionId: 's1', kept: false };

describe('proc-ledger（补充：读过界的输入）', () => {
  beforeEach(() => {
    runMigrations();
    loggerWarn.mockClear();
  });
  afterEach(() => closeDb());

  it('从未写过（没有行）：空台账，不告警——每次正常启动都是这个状态', () => {
    expect(loadProcLedger()).toEqual(EMPTY);
    expect(loggerWarn).not.toHaveBeenCalled();
  });

  it('旧格式向前兼容：缺 spawnCalledAt 归一为 null，其余字段照常保留且不告警', () => {
    writeRaw(JSON.stringify({
      version: 1,
      roots: [{ pid: 100, spawnedAt: 1000, exitedAt: 1500, lastSeenAt: null, streamSessionId: 's1', kept: false }],
      observed: [OBSERVED],
    }));
    expect(loadProcLedger()).toEqual({
      version: 1,
      roots: [{ ...ROOT, spawnCalledAt: null }],
      observed: [OBSERVED],
    });
    expect(loggerWarn).not.toHaveBeenCalled();
  });

  it('空串、带 BOM 的值：按空处理并告警，不抛', () => {
    for (const bad of ['', '   ', '\ufeff{"version":1,"roots":[],"observed":[]}']) {
      writeRaw(bad);
      expect(loadProcLedger()).toEqual(EMPTY);
    }
    expect(loggerWarn).toHaveBeenCalledTimes(3);
  });

  it('告警不带台账原文与 JSON.parse 的报错（原文里可能有进程名之类不该进日志的内容）', () => {
    const secret = 'SECRET-LEDGER-XYZ';
    writeRaw(`{"pid": "${secret}"`);
    expect(loadProcLedger()).toEqual(EMPTY);
    expect(loggerWarn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(loggerWarn.mock.calls)).not.toContain(secret);
  });
});

describe('proc-ledger（补充：顶层结构不对、版本号不是 1）', () => {
  beforeEach(() => {
    runMigrations();
    loggerWarn.mockClear();
  });
  afterEach(() => closeDb());

  it('顶层不是对象、缺键、键的类型不对：空台账 + 告警，不抛', () => {
    const bad = [
      '[]', '"x"', 'null', '123', 'true',
      '{}',
      JSON.stringify({ version: 1 }),
      JSON.stringify({ version: 1, roots: {}, observed: [] }),
      JSON.stringify({ version: 1, roots: [], observed: null }),
      JSON.stringify({ roots: [], observed: [] }),                 // 缺 version
      JSON.stringify({ version: '1', roots: [], observed: [] }),    // version 是字符串
    ];
    for (const value of bad) {
      writeRaw(value);
      expect(loadProcLedger(), `输入：${value}`).toEqual(EMPTY);
    }
    expect(loggerWarn).toHaveBeenCalledTimes(bad.length);
  });

  it('版本号不是 1（将来格式升级后又回退到旧版）：整份按空处理，不拿新格式的条目去猜', () => {
    writeRaw(JSON.stringify({ version: 2, roots: [ROOT], observed: [OBSERVED], extra: 1 }));
    expect(loadProcLedger()).toEqual(EMPTY);
    expect(loggerWarn).toHaveBeenCalledTimes(1);
    expect(loggerWarn.mock.calls[0]?.[1]).toMatchObject({ version: 2 });
  });

  it('库未初始化时读台账的告警说明原因（没有 kv_store 表），不带库路径以外的东西', () => {
    closeDb();
    const fresh = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-proc-ledger-fresh-'));
    const prior = process.env.AP_USER_DATA_DIR;
    process.env.AP_USER_DATA_DIR = fresh;
    try {
      expect(loadProcLedger()).toEqual(EMPTY);
    } finally {
      closeDb();
      if (prior === undefined) delete process.env.AP_USER_DATA_DIR;
      else process.env.AP_USER_DATA_DIR = prior;
      fs.rmSync(fresh, { recursive: true, force: true });
    }
    expect(loggerWarn).toHaveBeenCalledTimes(1);
    expect(loggerWarn.mock.calls[0]?.[0]).toContain('进程台账');
    expect(String(loggerWarn.mock.calls[0]?.[1].error)).toContain('kv_store');
  });
});

describe('proc-ledger（补充：条目级容错）', () => {
  beforeEach(() => {
    runMigrations();
    loggerWarn.mockClear();
  });
  afterEach(() => closeDb());

  it('非法的根条目跳过，合法的保留，并告警一次（带跳过条数）', () => {
    writeRaw(JSON.stringify({
      version: 1,
      roots: [
        ROOT,
        'junk',                                                     // 不是对象
        null,
        { ...ROOT, pid: '100' },                                    // pid 是字符串
        { ...ROOT, pid: -1 },                                       // pid 为负
        { ...ROOT, pid: 100.5 },                                    // pid 不是整数
        { ...ROOT, spawnedAt: null },                               // 缺启动时刻
        { ...ROOT, spawnedAt: '1000' },                             // 启动时刻是字符串
        { pid: 100, spawnedAt: 1000 },                              // 缺 streamSessionId / exitedAt / lastSeenAt / kept
        { ...ROOT, spawnCalledAt: 'oops' },                         // spawnCalledAt 脏值（非 null/number）→ 跳过，不退回 null 放宽下侧
        { ...ROOT, exitedAt: 'x' },                                 // exitedAt 脏值 → 跳过，不退回 O5 放宽上侧
        { ...ROOT, lastSeenAt: 'y' },                               // lastSeenAt 脏值
        { ...ROOT, kept: 'yes' },                                   // kept 脏值
      ],
      observed: [],
    }));
    const l = loadProcLedger();
    expect(l.roots).toEqual([ROOT]);
    expect(loggerWarn).toHaveBeenCalledTimes(1);
    expect(loggerWarn.mock.calls[0]?.[1]).toMatchObject({ skippedRoots: 12, skippedObserved: 0 });
  });

  it('非法的观测项跳过，合法的保留；观测项指向的根不在根列表里也照常保留', () => {
    writeRaw(JSON.stringify({
      version: 1,
      roots: [],
      observed: [
        OBSERVED,
        { ...OBSERVED, ppid: '100' },
        { ...OBSERVED, startMs: null },                             // 没有启动时刻就核不了身份
        { ...OBSERVED, rootPid: undefined },
        { ...OBSERVED, rootSpawnedAt: null },
        { ...OBSERVED, lastSeenAt: undefined },
        { ...OBSERVED, name: 7 },                                   // 镜像名不是字符串
        42,
      ],
    }));
    expect(loadProcLedger()).toEqual({ version: 1, roots: [], observed: [OBSERVED] });
    expect(loggerWarn).toHaveBeenCalledTimes(1);
    expect(loggerWarn.mock.calls[0]?.[1]).toMatchObject({ skippedRoots: 0, skippedObserved: 7 });
  });

  it('条目全部合法时不告警；将来格式多出来的字段读时丢弃', () => {
    writeRaw(JSON.stringify({ version: 1, roots: [{ ...ROOT, extra: 1 }], observed: [{ ...OBSERVED, extra: 2 }], extra: 3 }));
    expect(loadProcLedger()).toEqual({ version: 1, roots: [ROOT], observed: [OBSERVED] });
    expect(loggerWarn).not.toHaveBeenCalled();
  });
});

describe('proc-ledger（补充：写入）', () => {
  beforeEach(() => runMigrations());
  afterEach(() => closeDb());

  it('保存是覆盖写：两次保存后仍只有一行，值以最后一次为准；空台账也照常落盘', () => {
    saveProcLedger({ version: 1, roots: [ROOT], observed: [OBSERVED] });
    saveProcLedger(EMPTY);
    const rows = getDb().prepare('SELECT COUNT(*) AS n FROM kv_store WHERE key = ?').get(PROC_LEDGER_KEY) as { n: number };
    expect(rows.n).toBe(1);
    expect(readRaw()).toBe(JSON.stringify(EMPTY));
    expect(loadProcLedger()).toEqual(EMPTY);
  });

  it('往返保真：pid 为 0 的根、spawnCalledAt 为 null、已保留的根都原样读回', () => {
    const l = {
      version: 1 as const,
      roots: [{ ...ROOT, spawnCalledAt: null, kept: true }, { ...ROOT, pid: 0, spawnedAt: 0 }],
      observed: [OBSERVED, { ...OBSERVED, pid: 0 }],
    };
    saveProcLedger(l);
    expect(loadProcLedger()).toEqual(l);
  });

  it('库未初始化（没有 kv_store 表）时保存只告警不抛；之后跑了迁移，第一次保存就能写进去', () => {
    closeDb();
    const fresh = fs.mkdtempSync(path.join(os.tmpdir(), 'momo-proc-ledger-fresh-'));
    const prior = process.env.AP_USER_DATA_DIR;
    process.env.AP_USER_DATA_DIR = fresh;
    loggerWarn.mockClear();
    try {
      expect(() => saveProcLedger({ version: 1, roots: [ROOT], observed: [OBSERVED] })).not.toThrow();
      expect(loggerWarn).toHaveBeenCalledTimes(1);
      expect(String(loggerWarn.mock.calls[0]?.[1].error)).toContain('kv_store');
      runMigrations();
      saveProcLedger({ version: 1, roots: [ROOT], observed: [OBSERVED] });
      expect(loadProcLedger()).toEqual({ version: 1, roots: [ROOT], observed: [OBSERVED] });
    } finally {
      closeDb();
      if (prior === undefined) delete process.env.AP_USER_DATA_DIR;
      else process.env.AP_USER_DATA_DIR = prior;
      fs.rmSync(fresh, { recursive: true, force: true });
    }
  });
});
