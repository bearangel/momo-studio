// electron/tests/settings/close-behavior-setting.test.ts
//
// closeBehavior 设置（spec 2026-12-29 系统托盘 §5.6，Task 9）：
//   - IPC handler settings:updateGlobal 的 closeBehavior 枚举校验——信任边界在 IPC：
//     updateGlobalSettings 是 37 处调用的单一写者、类型已约束，不加校验（控制者裁定 2）；
//   - 写入 / 回读 / 缺省 undefined / 读操作零写入；
//   - Ruling R-10：closeBehavior 是按设备 / 平台的设置，不进 hub 镜像 PREFS_KEYS
//     （源码读取型锁，直接读 mirror-applier.ts 文本）。
//
// 夹具沿用 tests/settings/preset-auto-provision.test.ts 的既有模式：mock
// electron.ipcMain.handle 捕获生产 handler 直调 + 真 SQLite + runMigrations；不 mock 业务逻辑。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const handlers = vi.hoisted(
  () => new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
);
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
import { registerSettingsIpc } from '../../src/main/settings/ipc.handlers';
import { getGlobalSettings, updateGlobalSettings } from '../../src/main/settings/crud';

const tmpRoot = path.join(os.tmpdir(), `ap-settings-close-behavior-${Date.now()}-${process.pid}`);

/** 直读 kv_store 的 global_settings 行（value 与 updated_at 逐字核对用） */
function readKvRow(): { value: string; updated_at: string } | undefined {
  return getDb()
    .prepare('SELECT value, updated_at FROM kv_store WHERE key = ?')
    .get('global_settings') as { value: string; updated_at: string } | undefined;
}

/** 经捕获的 IPC handler 写全局设置（与渲染层 invoke 同一条信任边界） */
function invokeUpdateGlobal(patch: unknown): Promise<unknown> {
  const h = handlers.get('settings:updateGlobal');
  if (!h) throw new Error('settings:updateGlobal handler 未注册');
  return Promise.resolve(h(null, patch));
}

beforeEach(() => {
  fs.mkdirSync(tmpRoot, { recursive: true });
  process.env.AP_USER_DATA_DIR = tmpRoot;
  runMigrations();
  handlers.clear();
  registerSettingsIpc();
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.AP_USER_DATA_DIR;
});

describe('closeBehavior 设置（Task 9）', () => {
  it('updateGlobal({ closeBehavior: "tray" }) 后 getGlobalSettings().closeBehavior === "tray"', async () => {
    await invokeUpdateGlobal({ closeBehavior: 'tray' });
    expect(getGlobalSettings().closeBehavior).toBe('tray');
    // 落库形状：kv JSON 里确实带着该键（防「只在返回值塞字段、没落库」的假阳性）
    expect(JSON.parse(readKvRow()!.value).closeBehavior).toBe('tray');
  });

  it('写入 closeBehavior 后再写别的键（memoryEnabled）→ closeBehavior 仍在', async () => {
    await invokeUpdateGlobal({ closeBehavior: 'tray' });
    await invokeUpdateGlobal({ memoryEnabled: false });
    // 防逐字段返回值丢键：getGlobalSettings 若漏透传 closeBehavior，
    // updateGlobalSettings 读改写合并会把该键从 JSON 里抹掉
    expect(getGlobalSettings().closeBehavior).toBe('tray');
    expect(getGlobalSettings().memoryEnabled).toBe(false);
  });

  it('settings:updateGlobal 传非法 closeBehavior → 抛 "closeBehavior 只支持 ask / tray / quit"，库里零写入', async () => {
    // 先种一行不含 closeBehavior 的设置，记下 value / updated_at 基线
    updateGlobalSettings({ maxToolCalls: 50 });
    const before = readKvRow();
    if (!before) throw new Error('夹具：global_settings 行应已写入');

    await expect(invokeUpdateGlobal({ closeBehavior: 'banana' })).rejects.toThrow(
      'closeBehavior 只支持 ask / tray / quit',
    );

    // 零写入：kv_store 行的 value 与 updated_at 逐字不变
    const after = readKvRow();
    if (!after) throw new Error('夹具：global_settings 行不应被删除');
    expect(after.value).toBe(before.value);
    expect(after.updated_at).toBe(before.updated_at);
  });

  it('缺省（无键）读出 undefined，且读操作不产生任何写', () => {
    // 无行分支：读侧不造默认值（缺省语义在 close-behavior 的 resolveCloseBehavior 收敛）
    expect(getGlobalSettings().closeBehavior).toBeUndefined();
    expect(readKvRow()).toBeUndefined();

    // 有行但 JSON 无该键：透传 undefined，且连续读不产生任何写
    updateGlobalSettings({ maxToolCalls: 50 });
    const before = readKvRow();
    if (!before) throw new Error('夹具：global_settings 行应已写入');
    expect(JSON.parse(before.value).closeBehavior).toBeUndefined();
    expect(getGlobalSettings().closeBehavior).toBeUndefined();
    expect(getGlobalSettings().closeBehavior).toBeUndefined();
    expect(getGlobalSettings().closeBehavior).toBeUndefined();
    const after = readKvRow();
    if (!after) throw new Error('夹具：global_settings 行不应被删除');
    expect(after.value).toBe(before.value);
    expect(after.updated_at).toBe(before.updated_at);
  });

  it('closeBehavior 不在 hub 镜像的 PREFS_KEYS 里（按设备 / 平台的设置不跨节点同步）', () => {
    const src = fs.readFileSync(
      path.resolve(__dirname, '../../src/main/hub/mirror-applier.ts'),
      'utf8',
    );
    const literal = src.match(/const PREFS_KEYS = new Set\(\[([\s\S]*?)\]\);/)?.[1];
    expect(literal, '应能从 mirror-applier.ts 截出 PREFS_KEYS 数组字面量').toBeDefined();
    // 正向对照：截到的确实是白名单段（缺正向对照的否定断言会假绿）
    expect(literal).toContain("'memoryEnabled'");
    // Ruling R-10：closeBehavior 按设备 / 平台生效，不得随 hub 镜像跨节点同步
    expect(literal).not.toContain("'closeBehavior'");
  });
});
