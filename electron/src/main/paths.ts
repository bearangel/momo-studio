// electron/src/main/paths.ts
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// 测试注入口的存储（2026-11-27 事故整改 A1；修复环 1 改进程级槽位）。
// 为什么不用模块级变量：vi.resetModules() 会重建模块图，reset 后动态 import
// 到的全新 paths 实例里模块级变量是 undefined，回落又变回 os.homedir() ——
// reset 后新实例的回落是 <HOME>/.momo-studio（resource-ops-restart /
// preload-hub-channel-contract / single-instance 三个测试文件涉及该场景）。
// Symbol.for 进程级槽位跨模块图存活；生产代码没有写入者，回落行为逐字不变。
const INJECTED_SLOT = Symbol.for('momo-studio.paths.injectedDefaultUserDataDir');
const slot = globalThis as unknown as Record<symbol, string | undefined>;

function defaultUserDataDir(): string {
  return slot[INJECTED_SLOT] ?? path.join(os.homedir(), '.momo-studio');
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
 * 为什么在模块内注入而不是 vi.mock / 全局钉变量：本模块 8 个解析导出全部
 * 内部调用 resolveUserDataDir()（绑模块内局部函数），mock 单个导出拦不住
 * 其余；钩子里重设 env 也挡不住相邻钩子之间微任务队列让步缝里的同步调用。
 * 注入之后回落本身不再是真实目录，与钩子顺序、微任务时序无关；注入值存
 * 进程级槽位（见上方注释），vi.resetModules() 之后的新模块图同样生效。
 */
export function __setDefaultUserDataDirForTest(dir: string | undefined): void {
  slot[INJECTED_SLOT] = dir;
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

/** bash 后台命令的日志根目录（<userData>/tmp/bash-bg，不存在就建）——写日志一侧（运行时子进程）经它取；
 *  主进程的清扫现算同一路径、不调它——它会顺手建目录，而「目录不存在 → 返回 0 且不创建」是清扫的行为契约（设计附录 C14） */
export function resolveBashBgDir(): string {
  const dir = path.join(resolveTmpDir(), 'bash-bg');
  // 日志根目录只给本用户进出：下面的子目录 / 文件可能带连接串、令牌等敏感输出，
  // 同组与其他用户连列名都不该有机会（Windows 忽略 mode）。
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}
