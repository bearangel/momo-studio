// electron/src/main/paths.ts
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// 测试注入口的存储（__setDefaultUserDataDirForTest 写入）。生产路径下恒为
// undefined——defaultUserDataDir() 的回落行为逐字不变（2026-11-27 事故整改 A1）。
let injectedDefaultUserDataDir: string | undefined;

function defaultUserDataDir(): string {
  return injectedDefaultUserDataDir ?? path.join(os.homedir(), '.momo-studio');
}

/**
 * 【仅测试】注入 AP_USER_DATA_DIR 未设时的回落目录（传 undefined 恢复生产回落）。
 *
 * 用途：测试进程里 env 被删的窗口（afterEach 删掉变量之后、下一条用例
 * beforeEach 重设之前）内，任何 resolveUserDataDir() 调用都会走本回落——
 * 原回落是 ~/.momo-studio（用户真实数据库所在目录）。2026-11-27 事故：失败
 * 用例的残留异步恰在该窗口重新 getDb()，夹具数据写进了真实
 * ~/.momo-studio/state.db，并被下一条用例的缓存连接复用。
 *
 * 为什么在模块内注入而不是 vi.mock / 全局钉变量：本模块 9 个导出全部内部
 * 调用 resolveUserDataDir()（绑模块内局部函数），mock 单个导出拦不住其余；
 * 钩子里重设 env 也挡不住相邻钩子之间微任务队列让步缝里的同步调用。注入
 * 之后回落本身不再是真实目录，与钩子顺序、微任务时序无关。
 */
export function __setDefaultUserDataDirForTest(dir: string | undefined): void {
  injectedDefaultUserDataDir = dir;
}

export function resolveUserDataDir(): string {
  const dir = process.env.AP_USER_DATA_DIR ?? defaultUserDataDir();
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

export function resolveDbPath(): string {
  return path.join(resolveUserDataDir(), 'state.db');
}

export function resolveLogsDir(): string {
  const dir = path.join(resolveUserDataDir(), 'logs');
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

export function resolveSkillsDir(): string {
  const dir = path.join(resolveUserDataDir(), 'skills');
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

/** 临时文件目录（<userData>/tmp；git 导入等中转用途，AP_USER_DATA_DIR 注入可测） */
export function resolveTmpDir(): string {
  const dir = path.join(resolveUserDataDir(), 'tmp');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** 插件子系统根目录 <userData>/plugins/（spec 2026-10-15 §7.1，AP_USER_DATA_DIR 注入可测） */
export function resolvePluginsDir(): string {
  const dir = path.join(resolveUserDataDir(), 'plugins');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function resolvePluginInstalledDir(id: string, version: string): string {
  return path.join(resolvePluginsDir(), 'installed', id, version);
}

/** 跨更新持久数据目录 <userData>/plugins/data/<id>/（卸载时按 keepData 决定去留） */
export function resolvePluginDataDir(id: string): string {
  return path.join(resolvePluginsDir(), 'data', id);
}
