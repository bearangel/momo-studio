// electron/tests/ipc/preload-recurrence-preview-contract.test.ts
//
// 契约锁：task:previewRecurrence 通道（cron 化设计 R7）在 preload 与主进程 handler
// 两侧的字面量一致。做法与同目录 preload-skill-category-contract.test.ts /
// preload-oauth-channel-contract.test.ts 一致：不起真 Electron，读取两份源码机械比对。
// preload 运行于 sandbox（window.ts sandbox: true），不能运行时导入主进程模块——
// 通道名只能在 preload 与主进程 handler 各写一份，任何一端单独改名都必须让本测试
// 变红；读取 renderer 类型面（跨 workspace 的 fs 读）仅在本测试内合法。
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

function read(rel: string): string {
  return fs.readFileSync(path.join(__dirname, '../../..', rel), 'utf-8');
}

/** preload 里 previewRecurrence 行经 invoke 调用的通道字面量（从源码现取，不手抄） */
function preloadChannel(): string {
  const src = read('electron/src/preload/index.ts');
  const match = src.match(/previewRecurrence\s*:\s*\([^)]*\)\s*=>\s*invoke<[^(>]+>\(\s*'([^']+)'/);
  if (!match) throw new Error('preload 源码里没有 previewRecurrence 的 invoke 调用');
  return match[1]!;
}

/** 主进程里回调体调用 previewRecurrence( 的那个 ipcMain.handle 注册的通道字面量（从源码现取） */
function mainChannel(): string {
  const src = read('electron/src/main/task/ipc.handlers.ts');
  // handler 回调体里的唯一一处 previewRecurrence( 调用（import 行与注释都不带括号）
  const callAt = src.indexOf('previewRecurrence(');
  if (callAt < 0) throw new Error('主进程源码里没有 previewRecurrence 的调用');
  const handleAt = src.lastIndexOf('ipcMain.handle(', callAt);
  if (handleAt < 0) throw new Error('previewRecurrence 调用之前没有 ipcMain.handle 注册');
  const match = src.slice(handleAt, callAt).match(/ipcMain\.handle\(\s*'([^']+)'/);
  if (!match) throw new Error('主进程源码里没有该 handler 的通道字面量');
  return match[1]!;
}

describe('task:previewRecurrence 通道契约（cron 化设计 R7）', () => {
  it('preload 调用的通道字面量是设计定的 task:previewRecurrence', () => {
    expect(preloadChannel()).toBe('task:previewRecurrence');
  });

  it('主进程 ipcMain.handle 注册的是同一个通道串（两侧各从源码现取比对）', () => {
    expect(mainChannel()).toBe(preloadChannel());
  });

  it('renderer 类型面声明了 previewRecurrence 方法（Promise——调用处须 await）', () => {
    const types = read('renderer/src/ipc/types.d.ts');
    expect(types).toContain(
      'previewRecurrence(input: RecurrencePreviewInput): Promise<RecurrencePreview>;',
    );
  });
});
