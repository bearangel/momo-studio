// electron/tests/ipc/window-close-prompt-contract.test.ts
//
// 关闭询问往返通道的跨进程契约锁（系统托盘设计 2026-12-29 §5.6）。
//
// 做法与同目录 preload-open-external-contract.test.ts 一致：不起真 Electron，读取
// 两份源码机械比对。preload 运行于 sandbox（window.ts sandbox: true），不能运行时
// 导入主进程模块——通道名只能在 preload 与主进程协议叶子各写一份，任何一端单独
// 改名都必须让本测试变红（改通道名须两端同 commit；两侧源码的头注释并不指向本
// 测试，本测试是两侧字面量一致的唯一机械锁）。
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  WINDOW_CLOSE_REQUESTED_CHANNEL,
  WINDOW_RESOLVE_CLOSE_CHANNEL,
} from '../../src/main/window-close-protocol';

function read(rel: string): string {
  return fs.readFileSync(path.join(__dirname, '../../..', rel), 'utf-8');
}

describe('关闭询问往返通道跨进程契约（2026-12-29 系统托盘 §5.6）', () => {
  it("preload 源码含 'window:closeRequested' 与 'window:resolveClose'，与 window-close-protocol 常量逐字一致", () => {
    // 常量值就是字面量契约（preload 与主进程协议叶子各写同值字面量）
    expect(WINDOW_CLOSE_REQUESTED_CHANNEL).toBe('window:closeRequested');
    expect(WINDOW_RESOLVE_CLOSE_CHANNEL).toBe('window:resolveClose');

    const preloadSrc = read('electron/src/preload/index.ts');
    // 正则锚定调用形态，避免「文件里别处出现同名字符串」的空绿：
    // 订阅 / 退订必须真的走 ipcRenderer.on / off('window:closeRequested', handler)，
    // 回答必须真的走 invoke<...>('window:resolveClose', input)。
    expect(preloadSrc).toMatch(new RegExp(`ipcRenderer\\.on\\('${WINDOW_CLOSE_REQUESTED_CHANNEL}'`));
    expect(preloadSrc).toMatch(new RegExp(`ipcRenderer\\.off\\('${WINDOW_CLOSE_REQUESTED_CHANNEL}'`));
    expect(preloadSrc).toMatch(new RegExp(`invoke<[^>]*>\\('${WINDOW_RESOLVE_CLOSE_CHANNEL}'`));
    expect(preloadSrc).toContain('onCloseRequested:');
    expect(preloadSrc).toContain('resolveClose:');
  });

  it('types.d.ts 的 window 段声明了 onCloseRequested / resolveClose；GlobalSettings 声明了 closeBehavior', () => {
    const typesSrc = read('renderer/src/ipc/types.d.ts');
    expect(typesSrc).toMatch(
      /onCloseRequested\(callback: \(e: \{ requestId: number \}\) => void\): \(\) => void;/,
    );
    expect(typesSrc).toMatch(
      /resolveClose\(input: \{ requestId: number; action: 'tray' \| 'quit' \| 'cancel'; remember: boolean \}\): Promise<\{ ok: boolean \}>;/,
    );
    expect(typesSrc).toMatch(/closeBehavior\?: 'ask' \| 'tray' \| 'quit';/);
  });
});
